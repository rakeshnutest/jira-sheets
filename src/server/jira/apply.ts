/**
 * Replay compiled Jira DC REST groups against a transport.
 *
 * Pure aside from the clock and the injected transport, so tests drive it
 * with a local HTTP fixture. Group order is the order groups first appear.
 * Inside a group, calls run in `seq` order. `{createdKey}` is filled from
 * that group's create response before later calls. A failure stops the
 * group and leaves every later group free to run.
 */

import type { JiraOp } from './compile.ts'

export type TransportResult = {
  status: number
  json: unknown
  retryAfterMs?: number
}

export type Transport = (req: {
  method: string
  path: string
  body?: unknown
}) => Promise<TransportResult>

export type OpOutcome = {
  seq: number
  op: JiraOp['op']
  method: string
  path: string
  ok: boolean
  status: number | null
  error?: string
  skipped?: 'conflict' | 'placeholder'
}

export type GroupReport = {
  group: string
  rowId: number
  ok: boolean
  createdKey: string | null
  conflict: boolean
  error: string | null
  outcomes: OpOutcome[]
}

export type ReplayOptions = {
  transport: Transport
  /** Last time we successfully synced this row, epoch ms. Null = no baseline. */
  lastSyncAt?: (rowId: number) => number | null
  /** Pause between calls. Tests pass 0. */
  delayMs?: number
  /** Base for 2^attempt backoff on 429/5xx. */
  backoffMs?: number
  maxRetries?: number
  sleep?: (ms: number) => Promise<void>
}

const TODO_RE = /__TODO_[A-Z0-9_]+__/g

export function findPlaceholders(value: unknown): string[] {
  const found = new Set<string>()
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      for (const m of v.match(TODO_RE) ?? []) found.add(m)
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(value)
  return [...found]
}

function substitute(value: unknown, createdKey: string | null): unknown {
  if (!createdKey) return value
  if (typeof value === 'string') return value.replaceAll('{createdKey}', createdKey)
  if (Array.isArray(value)) return value.map((v) => substitute(v, createdKey))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, createdKey)
    return out
  }
  return value
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function groupOps(ops: JiraOp[]): JiraOp[][] {
  const order: string[] = []
  const by = new Map<string, JiraOp[]>()
  for (const op of ops) {
    if (!by.has(op.group)) {
      by.set(op.group, [])
      order.push(op.group)
    }
    by.get(op.group)!.push(op)
  }
  return order.map((g) => by.get(g)!.slice().sort((a, b) => a.seq - b.seq))
}

async function callWithBackoff(
  transport: Transport,
  req: { method: string; path: string; body?: unknown },
  backoffMs: number,
  maxRetries: number,
  sleep: (ms: number) => Promise<void>,
): Promise<TransportResult> {
  let last: TransportResult = { status: 0, json: null }
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    last = await transport(req)
    const retry = last.status === 429 || last.status >= 500
    if (!retry || attempt === maxRetries) return last
    const wait = last.retryAfterMs ?? backoffMs * 2 ** attempt
    await sleep(wait)
  }
  return last
}

function updatedMillis(json: unknown): number | null {
  if (!json || typeof json !== 'object') return null
  const fields = (json as { fields?: { updated?: string } }).fields
  const raw = fields?.updated
  if (!raw) return null
  const t = Date.parse(raw)
  return Number.isFinite(t) ? t : null
}

/**
 * Replay `ops`. Returns one report per group. A conflict or a failed call
 * stops that group only.
 */
export async function replayGroups(ops: JiraOp[], opts: ReplayOptions): Promise<GroupReport[]> {
  const delayMs = opts.delayMs ?? 40
  const backoffMs = opts.backoffMs ?? 200
  const maxRetries = opts.maxRetries ?? 3
  const sleep = opts.sleep ?? sleepDefault
  const reports: GroupReport[] = []

  for (const group of groupOps(ops)) {
    const first = group[0]!
    let createdKey: string | null = first.key
    const outcomes: OpOutcome[] = []
    let error: string | null = null
    let conflict = false
    let stopped = false

    for (const op of group) {
      if (stopped) break
      const path = String(substitute(op.path, createdKey))
      const body = substitute(op.body, createdKey)
      const todos = [...new Set([...findPlaceholders(path), ...findPlaceholders(body)])]
      if (todos.length) {
        const message = `Unresolved Jira config ${todos.join(', ')} — run npm run jira:doctor -- --write before this ${op.op}`
        outcomes.push({ seq: op.seq, op: op.op, method: op.method, path, ok: false, status: null, error: message, skipped: 'placeholder' })
        error = message
        stopped = true
        break
      }

      if (op.op === 'update' && op.key) {
        const probe = await callWithBackoff(
          opts.transport,
          { method: 'GET', path: `/rest/api/2/issue/${encodeURIComponent(op.key)}?fields=updated` },
          backoffMs, maxRetries, sleep,
        )
        const remote = updatedMillis(probe.json)
        const local = opts.lastSyncAt?.(op.rowId) ?? null
        if (probe.status >= 200 && probe.status < 300 && remote != null && local != null && remote > local) {
          const message = `Conflict on ${op.key}: Jira was updated at ${new Date(remote).toISOString()} after the last sync. Nothing in this group was written.`
          outcomes.push({ seq: op.seq, op: op.op, method: 'GET', path: `/rest/api/2/issue/${op.key}`, ok: false, status: probe.status, error: message, skipped: 'conflict' })
          error = message
          conflict = true
          stopped = true
          break
        }
      }

      if (delayMs > 0 && outcomes.length) await sleep(delayMs)
      const res = await callWithBackoff(
        opts.transport,
        { method: op.method, path, body },
        backoffMs, maxRetries, sleep,
      )
      const ok = res.status >= 200 && res.status < 300
      if (!ok) {
        const detail = res.json && typeof res.json === 'object'
          ? JSON.stringify(res.json).slice(0, 300)
          : `HTTP ${res.status}`
        const message = `Jira ${op.method} ${path} → ${res.status} ${detail}`
        outcomes.push({ seq: op.seq, op: op.op, method: op.method, path, ok: false, status: res.status, error: message })
        error = message
        stopped = true
        break
      }
      outcomes.push({ seq: op.seq, op: op.op, method: op.method, path, ok: true, status: res.status })
      if (op.op === 'create' && res.json && typeof res.json === 'object' && 'key' in res.json) {
        createdKey = String((res.json as { key: unknown }).key)
      }
    }

    reports.push({
      group: first.group,
      rowId: first.rowId,
      ok: !stopped && outcomes.length === group.length && outcomes.every((o) => o.ok),
      createdKey,
      conflict,
      error,
      outcomes,
    })
  }
  return reports
}

/** Map a Jira status name onto the six-stage pipeline. Unknown names stay put. */
export function stageFromStatus(name: string | null | undefined): string | null {
  const n = (name ?? '').trim().toLowerCase()
  if (!n) return null
  // Whole status names only. "reopened" must not match "open", and it is
  // still "to start" — the sheet does not grow a Reopened stage.
  if (['reopened', 'open', 'to do', 'to start', 'backlog', 'new', 'parking lot'].includes(n)) return 'to_start'
  if (['need info', 'testing pending', 'ready for test', 'pending review', 'code review', 'pending merge'].includes(n)) return 'testing_pending'
  if ([
    'in progress', 'in development', 'in review', 'blocked',
    'concept commit', 'execute commit', 'code complete met', 'roadmap gate met', 'target gate met',
    'design concept', 'final design review', 'in design (all)',
  ].includes(n)) return 'in_progress'
  if (['testing done', 'tested'].includes(n)) return 'testing_done'
  if (n === 'automation done') return 'automation_done'
  if (['done', 'closed', 'resolved', 'complete', 'cancelled', 'rejected', 'commit gate met', 'promotion gate met'].includes(n)) return 'done'
  return null
}

export type PullLocal = {
  summary: string
  description: string | null
  labels: string[]
  stage: string | null
  dirtyFields: string[]
  /** True when summary/description were edited locally since the last sync. */
  textDirty: boolean
}

export type PullRemote = {
  summary?: string
  description?: string | null
  labels?: string[]
  statusName?: string | null
  updated?: string | null
  comments?: Array<{ id: string; author: string; authorDisplay?: string; body: string; created: string }>
}

export type PullMerge = {
  summary?: string
  description?: string | null
  labels?: string[]
  stage?: string | null
  remoteUpdatedAt?: number | null
  comments: PullRemote['comments']
  skipped: string[]
}

/** Additive, conflict-aware merge. Dirty local fields are kept and reported. */
export function mergePull(local: PullLocal, remote: PullRemote): PullMerge {
  const skipped: string[] = []
  const out: PullMerge = { comments: [], skipped }
  if (remote.summary != null && remote.summary !== local.summary) {
    if (local.textDirty) skipped.push('summary')
    else out.summary = remote.summary
  }
  if (remote.description != null && remote.description !== local.description) {
    if (local.textDirty) skipped.push('description')
    else out.description = remote.description
  }
  if (remote.labels) {
    if (local.dirtyFields.includes('labels')) skipped.push('labels')
    else {
      const same = remote.labels.length === local.labels.length
        && remote.labels.every((l) => local.labels.includes(l))
      if (!same) out.labels = [...remote.labels]
    }
  }
  const stage = stageFromStatus(remote.statusName)
  if (stage && stage !== local.stage) {
    if (local.dirtyFields.includes('stage')) skipped.push('stage')
    else out.stage = stage
  }
  if (remote.updated) {
    const t = Date.parse(remote.updated)
    if (Number.isFinite(t)) out.remoteUpdatedAt = t
  }
  out.comments = remote.comments ?? []
  return out
}
