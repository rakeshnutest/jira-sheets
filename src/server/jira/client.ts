/**
 * Jira Data Center adapter — SPEC §6.2. REST API v2 + Agile 1.0.
 *
 * Everything Jira-specific lives behind this interface, which is the seam a
 * Cloud adapter would slot into later (§12: /api/3, accountId, ADF, parent).
 */
import { readToken, serverInfo, recordError } from './credential.ts'
import { log } from '../log.ts'
import { run, now } from '../db/index.ts'

export class JiraError extends Error {
  readonly status: number
  readonly errorMessages: string[]
  readonly errors: Record<string, string>

  constructor(message: string, status: number, errorMessages: string[] = [], errors: Record<string, string> = {}) {
    super(message)
    this.name = 'JiraError'
    this.status = status
    this.errorMessages = errorMessages
    this.errors = errors
  }

  /** Jira's own text beats any generic message we could invent (§11). */
  get detail(): string {
    const parts = [...this.errorMessages, ...Object.entries(this.errors).map(([k, v]) => `${k}: ${v}`)]
    return parts.length ? parts.join('; ') : this.message
  }
}

/**
 * A message the user can act on.
 *
 * Jira's own `errorMessages` beats anything we could invent (§11). For network
 * failures, undici reports only "fetch failed" — useless at setup time, which
 * is exactly when connection problems happen — so the underlying cause is
 * translated into the actual next step.
 */
const NET_HINTS: Record<string, string> = {
  ENOTFOUND: 'host not found — check the base URL spelling and your DNS',
  EAI_AGAIN: 'DNS lookup failed — check network or DNS resolution',
  ECONNREFUSED: 'connection refused — the host is reachable but nothing is listening on that port',
  ECONNRESET: 'connection reset by the server',
  ETIMEDOUT: 'connection timed out — check VPN or firewall rules',
  UND_ERR_CONNECT_TIMEOUT: 'connection timed out — check VPN or firewall rules',
  UND_ERR_HEADERS_TIMEOUT: 'the server accepted the connection but sent no response in time',
  CERT_HAS_EXPIRED: 'the TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed TLS certificate — add your CA to NODE_EXTRA_CA_CERTS',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS chain could not be verified — add your CA to NODE_EXTRA_CA_CERTS',
  SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in the chain — add your CA to NODE_EXTRA_CA_CERTS',
}

export function errDetail(e: unknown): string {
  if (e instanceof JiraError) return e.detail
  if (e instanceof Error) {
    if (e.name === 'AbortError' || e.name === 'TimeoutError') {
      return 'request timed out — Jira did not respond in time'
    }
    const cause = (e as { cause?: { code?: string; message?: string } }).cause
    const code = cause?.code
    if (code) {
      const hint = NET_HINTS[code]
      return hint ? `${hint} (${code})` : `${cause?.message ?? e.message} (${code})`
    }
    return e.message
  }
  return String(e)
}

export function errStatus(e: unknown): number | null {
  return e instanceof JiraError ? e.status : null
}

export type Creds = { baseUrl: string; token: string; authKind: string; basicUsername: string | null }

export function credsFromDb(): Creds {
  const srv = serverInfo()
  const t = readToken()
  if (!srv || !t) throw new JiraError('Jira connection is not configured', 503)
  return { baseUrl: srv.base_url, token: t.token, authKind: t.authKind, basicUsername: t.basicUsername }
}

function authHeader(c: Pick<Creds, 'token' | 'authKind' | 'basicUsername'>): string {
  if (c.authKind === 'basic') {
    return 'Basic ' + Buffer.from(`${c.basicUsername ?? ''}:${c.token}`).toString('base64')
  }
  return `Bearer ${c.token}`
}

const MAX_CONCURRENT = 4
let inflight = 0
const queue: Array<() => void> = []
/** Global pause honouring Retry-After (§12). */
let pausedUntil = 0

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (inflight >= MAX_CONCURRENT) await new Promise<void>((r) => queue.push(r))
  inflight++
  try {
    const wait = pausedUntil - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    return await fn()
  } finally {
    inflight--
    queue.shift()?.()
  }
}

export type ReqOpts = {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  query?: Record<string, string | number | boolean | undefined>
  creds?: Creds
  timeoutMs?: number
  /** Agile API instead of /rest/api/2 */
  agile?: boolean
  retries?: number
}

export async function request<T = unknown>(path: string, opts: ReqOpts = {}): Promise<T> {
  const c = opts.creds ?? credsFromDb()
  const base = opts.agile ? '/rest/agile/1.0' : '/rest/api/2'
  const url = new URL(c.baseUrl + base + path)
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v))
  }
  const method = opts.method ?? 'GET'
  const maxRetries = opts.retries ?? 1
  const started = Date.now()

  for (let attempt = 0; ; attempt++) {
    const res = await slot(async () => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 30_000)
      try {
        return await fetch(url, {
          method,
          headers: {
            authorization: authHeader(c),
            accept: 'application/json',
            'content-type': 'application/json',
            'x-atlassian-token': 'no-check',
            'user-agent': 'JiraSheets/0.1',
          },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: ctl.signal,
        })
      } finally {
        clearTimeout(timer)
      }
    })

    if (res.status === 429 || res.status === 503) {
      const ra = Number(res.headers.get('retry-after') ?? '5')
      pausedUntil = Date.now() + (Number.isFinite(ra) ? ra * 1000 : 5000)
      log.warn('jira rate limited — pausing', { status: res.status, retryAfterS: ra })
      if (attempt < maxRetries) continue
    }

    const text = await res.text()
    run(
      `INSERT INTO sync_log (scope,target,direction,http_method,http_path,http_status,started_at,finished_at,outcome)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      'jira', path, method === 'GET' ? 'pull' : 'push', method,
      base + path, res.status, started, now(), res.ok ? 'ok' : 'error',
    )

    if (!res.ok) {
      let msgs: string[] = []
      let errs: Record<string, string> = {}
      try {
        const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> }
        msgs = j.errorMessages ?? []
        errs = j.errors ?? {}
      } catch { /* HTML error page, or empty body */ }
      if (res.status === 401 || res.status === 403) {
        recordError(`${res.status} — ${msgs.join('; ') || 'token rejected by Jira'}`)
      }
      if (res.status >= 500 && attempt < maxRetries) continue
      throw new JiraError(`Jira ${method} ${base}${path} → ${res.status}`, res.status, msgs, errs)
    }

    log.debug('jira ok', { method, path, status: res.status, ms: Date.now() - started })
    return (text ? JSON.parse(text) : undefined) as T
  }
}

/* ---- the calls M0 needs ------------------------------------------------- */

export type Myself = { name: string; displayName: string; emailAddress?: string; active?: boolean }
export type ServerInfo = { version: string; versionNumbers: number[]; deploymentType?: string; baseUrl?: string }
export type JiraField = {
  id: string; name: string; custom: boolean
  schema?: { type?: string; custom?: string; items?: string }
}
export type Project = { id: string; key: string; name: string }
export type IssueType = { id: string; name: string; subtask: boolean }
export type StatusCat = { id: string; key: string; name: string }
export type Status = { id: string; name: string; statusCategory?: StatusCat }
export type LinkType = { id: string; name: string; inward: string; outward: string }
export type Board = { id: number; name: string; type: string }

export const jira = {
  myself: (creds?: Creds) => request<Myself>('/myself', { creds }),
  serverInfo: (creds?: Creds) => request<ServerInfo>('/serverInfo', { creds }),
  projects: () => request<Project[]>('/project'),
  fields: () => request<JiraField[]>('/field'),
  issueTypes: () => request<IssueType[]>('/issuetype'),
  projectStatuses: (key: string) =>
    request<Array<{ id: string; name: string; subtask: boolean; statuses: Status[] }>>(`/project/${encodeURIComponent(key)}/statuses`),
  linkTypes: () => request<{ issueLinkTypes: LinkType[] }>('/issueLinkType'),
  permissions: (projectKey?: string) =>
    request<{ permissions: Record<string, { havePermission: boolean }> }>('/mypermissions', {
      query: { projectKey },
    }),
  boards: (projectKey: string) =>
    request<{ values: Board[] }>('/board', { agile: true, query: { projectKeyOrId: projectKey } }),
  components: (projectKey: string) =>
    request<Array<{ id: string; name: string; description?: string }>>(`/project/${encodeURIComponent(projectKey)}/components`),
  versions: (projectKey: string) =>
    request<Array<{ id?: string; name: string; released?: boolean; archived?: boolean; releaseDate?: string }>>(`/project/${encodeURIComponent(projectKey)}/versions`),
  createMetaTypes: (projectKey: string) =>
    request<{ values?: Array<{ id: string; name: string }> }>(`/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`),
  createMetaFields: (projectKey: string, typeId: string) =>
    request<{ values?: MetaField[] }>(`/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(typeId)}`, {
      query: { maxResults: 200 },
    }),
  search: (jql: string, maxResults = 20) =>
    request<{ issues?: Array<{ key: string; fields?: { summary?: string; description?: string; status?: { name?: string } } }> }>('/search', {
      query: { jql, fields: 'summary,description,status', maxResults },
    }),
}

type MetaField = {
  fieldId?: string
  name?: string
  required?: boolean
  schema?: { type?: string; custom?: string }
  allowedValues?: Array<{ name?: string; value?: string }>
}

/** Verify a candidate token WITHOUT persisting it — the validate half of §6.1. */
export async function verifyCandidate(baseUrl: string, token: string, authKind: 'pat' | 'basic' = 'pat', basicUsername: string | null = null) {
  const creds: Creds = { baseUrl: baseUrl.replace(/\/+$/, ''), token, authKind, basicUsername }
  const [me, info] = await Promise.all([jira.myself(creds), jira.serverInfo(creds)])
  return { me, info, creds }
}
