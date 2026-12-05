/**
 * Git dashboard — GitHub repos parsed for commits referencing issue keys.
 *
 * The token is envelope-encrypted exactly like the Jira PAT and is never
 * returned by any route. Parsing runs on demand or on a per-repo schedule;
 * a commit whose subject mentions a row's issue key is attached to that row
 * as a `commit` link, which the close gate and the 🔗 column then see.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { all, get, run, tx, now } from '../db/index.ts'
import { seal, open as unseal, loadOrCreateKek } from '../crypto/envelope.ts'
import { env } from '../env.ts'
import { log, registerSecret } from '../log.ts'
import { isDemo } from './demo.ts'
import { extractIssueKeys } from '../gitkeys.ts'
import { jiraReady, transitionIssue } from '../jira/live.ts'

const { kek } = loadOrCreateKek(env.kek, env.kekPath)

/* ---- token ---------------------------------------------------------------- */

function readGhToken(): string | null {
  const t = get<{ token_cipher: Uint8Array; token_nonce: Uint8Array; dek_cipher: Uint8Array }>(
    'SELECT token_cipher, token_nonce, dek_cipher FROM git_token WHERE id=1',
  )
  if (!t) return null
  const token = unseal(
    { cipher: Buffer.from(t.token_cipher), nonce: Buffer.from(t.token_nonce), dekCipher: Buffer.from(t.dek_cipher) },
    kek,
  )
  registerSecret(token)
  return token
}

async function gh<T>(path: string, token: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'JiraSheets/0.1',
      'x-github-api-version': '2022-11-28',
    },
  })
  if (!res.ok) {
    const body = await res.text()
    let msg = `GitHub ${res.status}`
    try { msg = (JSON.parse(body) as { message?: string }).message ?? msg } catch { /* html */ }
    throw Object.assign(new Error(msg), { status: res.status })
  }
  return res.json() as Promise<T>
}

/**
 * Validate-then-store, shared by every way a token can arrive (setup route,
 * admin rotation, install-time env). Reads GitHub's
 * `github-authentication-token-expiration` header so renewal becomes a
 * banner instead of an outage. The token itself is sealed and never
 * readable back through any route.
 */
export async function saveGhToken(token: string, expectedLogin?: string): Promise<{ login: string; expiresAt: number | null }> {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'JiraSheets/0.1',
      'x-github-api-version': '2022-11-28',
    },
  })
  if (!res.ok) {
    let msg = `GitHub ${res.status}`
    try { msg = (JSON.parse(await res.text()) as { message?: string }).message ?? msg } catch { /* html */ }
    throw Object.assign(new Error(msg), { status: res.status })
  }
  const me = await res.json() as { login: string }
  // Catch the classic mistake — pasting a token from the wrong account —
  // BEFORE anything is stored.
  if (expectedLogin && me.login.toLowerCase() !== expectedLogin.trim().toLowerCase()) {
    throw Object.assign(
      new Error(`That token belongs to "${me.login}", not "${expectedLogin.trim()}" — check which account created it.`),
      { status: 400 },
    )
  }
  // e.g. "2027-01-15 12:00:00 UTC" on fine-grained tokens; absent on classic ones
  const expHdr = res.headers.get('github-authentication-token-expiration')
  const expiresAt = expHdr ? (Date.parse(expHdr.replace(' UTC', 'Z').replace(' ', 'T')) || null) : null
  const s = seal(token, kek)
  run(
    `INSERT INTO git_token (id, token_cipher, token_nonce, dek_cipher, token_fingerprint, gh_login, expires_at, verified_at, last_error)
     VALUES (1,?,?,?,?,?,?,?,NULL)
     ON CONFLICT(id) DO UPDATE SET token_cipher=excluded.token_cipher, token_nonce=excluded.token_nonce,
       dek_cipher=excluded.dek_cipher, token_fingerprint=excluded.token_fingerprint,
       gh_login=excluded.gh_login, expires_at=excluded.expires_at, verified_at=excluded.verified_at, last_error=NULL`,
    s.cipher, s.nonce, s.dekCipher, s.fingerprint, me.login, expiresAt, now(),
  )
  registerSecret(token)
  log.info('github token saved', { login: me.login, fingerprint: s.fingerprint, expiresAt })
  return { login: me.login, expiresAt }
}

/** Install-time entry: consume JIRASHEETS_GIT_TOKEN once, like the Jira PAT. */
export async function bootstrapGitToken() {
  if (!env.gitTokenBootstrap) return
  if (get('SELECT 1 FROM git_token WHERE id=1')) return
  try {
    const r = await saveGhToken(env.gitTokenBootstrap, env.gitUserBootstrap || undefined)
    log.info('github token configured from bootstrap value', { login: r.login })
  } catch (e) {
    log.warn('bootstrap GitHub token failed verification — set it in the Git dashboard', { reason: String((e as Error).message) })
  }
}

/* ---- parse ---------------------------------------------------------------- */

type GhCommit = {
  sha: string
  html_url: string
  commit: { message: string; author?: { name?: string; date?: string } }
  kind?: 'commit' | 'pr'
  merged?: boolean
  /** Branch names, PR bodies — scanned for keys, not stored as the subject. */
  extra?: string
}

/**
 * Everything one commit does to the sheet, in one transaction-safe step:
 * store it, link it to matching rows, and — because a commit on the default
 * branch IS the merge signal — advance those rows to Done.
 *
 * Deliberate limits, matching §7.6's remote-transition rule:
 *   - never downgrades: done/testing/automation stages are left alone
 *   - never advances a blocked row — merged code does not unblock anything
 *   - never auto-spawns follow-ups: that prompt is for a human, so the row
 *     keeps its "create follow-ups" affordance instead
 * In a connected deployment the same advance queues a Jira transition; the
 * stage recorded here is what the push sends.
 */
function looksOncall(rowId: number, summary: string | null): boolean {
  if (/on-?call/i.test(summary ?? '')) return true
  const labels = all<{ name: string }>('SELECT name FROM row_label WHERE row_id=?', rowId)
  return labels.some((l) => /on-?call/i.test(l.name))
}

function applyCommit(repoId: number, c: GhCommit): { matched: boolean; linked: number; advanced: string[]; held: string[]; engClose: string[] } {
  const subject = c.commit.message.split('\n')[0]!.slice(0, 300)
  const keys = extractIssueKeys(c.commit.message, c.extra)
  const merged = c.merged === true || /^merge[d ]/i.test(subject)
  const kind = c.kind ?? 'commit'
  run(
    `INSERT INTO git_commit (repo_id, sha, message, author, committed_at, url, issue_keys, is_merge, kind)
     VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id, sha) DO UPDATE SET
       is_merge=excluded.is_merge, kind=excluded.kind, issue_keys=excluded.issue_keys`,
    repoId, c.sha, subject, c.commit.author?.name ?? null,
    c.commit.author?.date ? Date.parse(c.commit.author.date) : null,
    c.html_url, JSON.stringify(keys), merged ? 1 : 0, kind,
  )
  let linked = 0
  const advanced: string[] = []
  const held: string[] = []
  const engClose: string[] = []
  const landed = kind === 'pr' ? merged : true
  for (const key of keys) {
    const row = get<{ id: number; sheet_id: number; summary: string | null; stage: string | null; blocked: number; status_name: string | null }>(
      'SELECT id, sheet_id, summary, stage, blocked, status_name FROM row WHERE issue_key=? AND deleted_at IS NULL', key,
    )
    if (landed && /^ENG-\d+$/.test(key)) {
      if (row?.blocked) held.push(key)
      else if (row && looksOncall(row.id, row.summary)) { /* oncall stays as it is */ }
      else if ((row?.status_name ?? '').toLowerCase() !== 'closed') engClose.push(key)
    }
    if (!row) continue
    const fid = get<{ id: number }>(
      `SELECT f.id FROM field_def f JOIN sheet s ON s.workbook_id=f.workbook_id
        WHERE s.id=? AND f.key='links'`, row.sheet_id,
    )?.id
    if (fid) {
      const cur = get<{ value: string | null }>('SELECT value FROM cell WHERE row_id=? AND field_id=?', row.id, fid)
      const list = cur?.value ? (JSON.parse(cur.value) as Array<{ url: string }>) : []
      if (!list.some((l) => l.url === c.html_url)) {
        list.push({ type: kind === 'pr' ? 'pr' : 'commit', url: c.html_url, title: subject, merged } as never)
        run(
          `INSERT INTO cell (row_id, field_id, value, dirty, updated_at) VALUES (?,?,?,0,?)
           ON CONFLICT(row_id, field_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          row.id, fid, JSON.stringify(list), now(),
        )
        linked++
      }
    }
    const advances = landed && !/^ENG-\d+$/.test(key)
    if (advances && (row.stage === 'to_start' || row.stage === 'in_progress')) {
      if (row.blocked) {
        held.push(key)   // merged, but still flagged — a human decides
      } else {
        run(
          `UPDATE row SET stage='done', status_name='done', status_category='done', updated_at=? WHERE id=?`,
          now(), row.id,
        )
        run(
          'INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
          'stage.auto.git-merge', 'row', String(row.id),
          JSON.stringify({ key, sha: c.sha.slice(0, 7), to: 'done' }), now(),
        )
        advanced.push(key)
      }
    }
  }
  return { matched: keys.length > 0, linked, advanced, held, engClose }
}

async function closeParsedEng(keys: string[]): Promise<{ closed: string[]; skipped: string[]; errors: string[] }> {
  const closed: string[] = []
  const skipped: string[] = []
  const errors: string[] = []
  if (isDemo() || !jiraReady()) return { closed, skipped, errors }
  for (const key of [...new Set(keys)]) {
    try {
      const res = await transitionIssue(key, 'Closed')
      if (!res.ok) {
        errors.push(res.error ?? key)
        run(`UPDATE row SET sync_state='error', sync_error=?, updated_at=? WHERE issue_key=? AND deleted_at IS NULL`,
          (res.error ?? 'close failed').slice(0, 300), now(), key)
        continue
      }
      if (res.skipped) { skipped.push(key); continue }
      run(
        `UPDATE row SET stage='done', status_name='Closed', status_category='done', sync_state='synced', sync_error=NULL, updated_at=?
          WHERE issue_key=? AND deleted_at IS NULL`,
        now(), key,
      )
      run(
        'INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
        'jira.auto.git-close', 'issue', key,
        JSON.stringify({ key, to: 'Closed' }), now(),
      )
      closed.push(key)
    } catch (e) {
      errors.push(`${key}: ${(e as Error).message}`)
    }
  }
  return { closed, skipped, errors }
}

export async function parseRepo(repoId: number): Promise<{ fetched: number; matched: number; linked: number; prs: number; advanced: string[]; held: string[]; jiraClosed: string[]; jiraErrors: string[] }> {
  const repo = get<{ id: number; owner: string; name: string; last_sha: string | null }>(
    'SELECT id, owner, name, last_sha FROM git_repo WHERE id=?', repoId,
  )
  if (!repo) throw new Error('No such repo')
  const token = readGhToken()
  if (!token) throw new Error('No GitHub token configured')
  const markAuthFailure = (e: unknown) => {
    if ((e as { status?: number }).status === 401) {
      run("UPDATE git_token SET last_error='401 — token expired or revoked. Update it in the Git dashboard.' WHERE id=1")
    }
  }

  let fetched = 0, matched = 0, linked = 0, prs = 0
  const advanced: string[] = []
  const held: string[] = []
  const engClose: string[] = []
  try {
    const commits = await gh<GhCommit[]>(`/repos/${repo.owner}/${repo.name}/commits?per_page=100`, token)
    type GhPr = {
      number: number
      title: string
      body: string | null
      html_url: string
      merged_at: string | null
      updated_at: string
      user?: { login?: string }
      head?: { ref?: string }
    }
    const pulls = await gh<GhPr[]>(`/repos/${repo.owner}/${repo.name}/pulls?state=all&per_page=50&sort=updated&direction=desc`, token)
    const newestSha = commits[0]?.sha ?? repo.last_sha
    tx(() => {
      for (const c of commits) {
        if (c.sha === repo.last_sha) break   // incremental: stop at the last seen commit
        fetched++
        const eff = applyCommit(repo.id, c)
        if (eff.matched) matched++
        linked += eff.linked
        advanced.push(...eff.advanced)
        held.push(...eff.held)
        engClose.push(...eff.engClose)
      }
      for (const pr of pulls) {
        prs++
        const eff = applyCommit(repo.id, {
          sha: `pr-${pr.number}`,
          html_url: pr.html_url,
          kind: 'pr',
          merged: pr.merged_at != null,
          extra: `${pr.body ?? ''}\n${pr.head?.ref ?? ''}`,
          commit: {
            message: pr.title,
            author: { name: pr.user?.login, date: pr.merged_at ?? pr.updated_at },
          },
        })
        if (eff.matched) matched++
        linked += eff.linked
        advanced.push(...eff.advanced)
        held.push(...eff.held)
        engClose.push(...eff.engClose)
      }
      run(
        `UPDATE git_repo SET last_parsed_at=?, last_sha=?, last_status='ok', last_error=NULL,
           commit_count=(SELECT COUNT(*) FROM git_commit WHERE repo_id=?),
           matched_count=(SELECT COUNT(*) FROM git_commit WHERE repo_id=? AND issue_keys<>'[]'),
           next_parse_at=CASE WHEN parse_interval_min IS NULL THEN NULL
                              ELSE ? + parse_interval_min*60000 END
         WHERE id=?`,
        now(), newestSha, repo.id, repo.id, now(), repo.id,
      )
    })
    const jira = await closeParsedEng(engClose)
    return { fetched, matched, linked, prs, advanced, held, jiraClosed: jira.closed, jiraErrors: jira.errors }
  } catch (e) {
    markAuthFailure(e)
    run('UPDATE git_repo SET last_status=?, last_error=?, last_parsed_at=? WHERE id=?',
      'error', String((e as Error).message).slice(0, 300), now(), repoId)
    throw e
  }
}

/** Scheduler: one timer, parses whatever is due. Survives nothing — it is
 *  rebuilt on boot, which is the right behaviour for an in-process schedule. */
export function startGitScheduler() {
  setInterval(async () => {
    const due = all<{ id: number; owner: string; name: string }>(
      'SELECT id, owner, name FROM git_repo WHERE next_parse_at IS NOT NULL AND next_parse_at <= ?', now(),
    )
    for (const r of due) {
      try {
        const res = await parseRepo(r.id)
        log.info('git scheduled parse', { repo: `${r.owner}/${r.name}`, ...res })
      } catch (e) {
        log.warn('git scheduled parse failed', { repo: `${r.owner}/${r.name}`, err: String((e as Error).message) })
      }
    }
  }, 60_000)
}

/* ---- routes ---------------------------------------------------------------- */

export function registerGit(app: FastifyInstance, requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  app.get('/api/git/status', async () => {
    const t = get<{ gh_login: string | null; token_fingerprint: string | null; verified_at: number | null; last_error: string | null; expires_at: number | null }>(
      'SELECT gh_login, token_fingerprint, verified_at, last_error, expires_at FROM git_token WHERE id=1',
    )
    return {
      tokenConfigured: !!t,
      ghLogin: t?.gh_login ?? null,
      fingerprint: t?.token_fingerprint ?? null,
      expiresAt: t?.expires_at ?? null,
      daysToExpiry: t?.expires_at ? Math.floor((t.expires_at - Date.now()) / 86_400_000) : null,
      verifiedAt: t?.verified_at ?? null,
      lastError: t?.last_error ?? null,
      repos: all(`SELECT id, owner, name, default_branch, parse_interval_min, last_parsed_at,
                         last_status, last_error, commit_count, matched_count FROM git_repo ORDER BY owner, name`),
    }
  })

  /** Rotate the token: validated against /user BEFORE it replaces anything. */
  app.put<{ Body: { token: string; expectedLogin?: string } }>('/api/git/token', { preHandler: requireAdmin }, async (req, reply) => {
    const token = (req.body?.token ?? '').trim()
    if (!token) return reply.code(400).send({ error: { code: 'missing', message: 'token is required' } })
    try {
      const r = await saveGhToken(token, req.body?.expectedLogin)
      return { ok: true, ghLogin: r.login, expiresAt: r.expiresAt }
    } catch (e) {
      return reply.code(400).send({ error: { code: 'verify_failed', message: String((e as Error).message) } })
    }
  })

  /**
   * Setup-time entry, open like the other /api/setup routes — but ONLY while
   * no token exists. Once one is set, every change goes through the
   * admin-gated rotation above.
   */
  app.post<{ Body: { token: string; expectedLogin?: string } }>('/api/setup/git-token', async (req, reply) => {
    if (get('SELECT 1 FROM git_token WHERE id=1')) {
      return reply.code(409).send({
        error: { code: 'already_set', message: 'A GitHub token is already configured — rotate it from the Git dashboard (admin).' },
      })
    }
    const token = (req.body?.token ?? '').trim()
    if (!token) return reply.code(400).send({ error: { code: 'missing', message: 'token is required' } })
    try {
      const r = await saveGhToken(token, req.body?.expectedLogin)
      return { ok: true, ghLogin: r.login, expiresAt: r.expiresAt }
    } catch (e) {
      return reply.code(400).send({ error: { code: 'verify_failed', message: String((e as Error).message) } })
    }
  })

  app.post<{ Body: { repo: string; intervalMin?: number | null } }>(
    '/api/git/repos', { preHandler: requireAdmin },
    async (req, reply) => {
      const raw = (req.body?.repo ?? '').trim()
        .replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '')
      const m = /^([\w.-]+)\/([\w.-]+)$/.exec(raw)
      if (!m) return reply.code(400).send({ error: { code: 'bad_repo', message: 'Use owner/name or a github.com URL' } })
      const token = readGhToken()
      if (!token) return reply.code(409).send({ error: { code: 'no_token', message: 'Set the GitHub token first' } })
      try {
        const info = await gh<{ default_branch: string }>(`/repos/${m[1]}/${m[2]}`, token)
        const interval = req.body?.intervalMin ?? null
        run(
          `INSERT INTO git_repo (owner, name, default_branch, parse_interval_min, next_parse_at, created_at)
           VALUES (?,?,?,?,?,?)`,
          m[1], m[2], info.default_branch, interval,
          interval ? now() : null, now(),
        )
        return { ok: true, owner: m[1], name: m[2], defaultBranch: info.default_branch }
      } catch (e) {
        const err = e as { status?: number; message?: string }
        return reply.code(err.status === 404 ? 404 : 400).send({
          error: { code: 'repo_failed', message: err.status === 404 ? `Repo ${raw} not found, or the token cannot see it` : String(err.message) },
        })
      }
    },
  )

  app.patch<{ Params: { id: string }; Body: { intervalMin: number | null } }>(
    '/api/git/repos/:id', { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM git_repo WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such repo' } })
      }
      const interval = req.body?.intervalMin ?? null
      run('UPDATE git_repo SET parse_interval_min=?, next_parse_at=? WHERE id=?',
        interval, interval ? now() : null, id)
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/git/repos/:id', { preHandler: requireAdmin }, async (req) => {
    run('DELETE FROM git_repo WHERE id=?', Number(req.params.id))
    return { ok: true }
  })

  app.post<{ Body: { repoId?: number } }>('/api/git/sync', async (req, reply) => {
    const id = Number(req.body?.repoId)
    if (!id) return reply.code(400).send({ error: { code: 'missing', message: 'repoId is required' } })
    try {
      return { ok: true, ...(await parseRepo(id)) }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'parse_failed', message: String((e as Error).message) } })
    }
  })

  app.post<{ Params: { id: string } }>('/api/git/repos/:id/parse', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const res = await parseRepo(Number(req.params.id))
      return { ok: true, ...res }
    } catch (e) {
      return reply.code(502).send({ error: { code: 'parse_failed', message: String((e as Error).message) } })
    }
  })

  /**
   * Demo-only: feed a fabricated merged commit through the SAME pipeline the
   * real parser uses, so the merge → link → Done flow is demonstrable without
   * polluting a real repository's history.
   */
  app.post<{ Body: { message: string } }>('/api/git/simulate', { preHandler: requireAdmin }, async (req, reply) => {
    if (!isDemo()) return reply.code(409).send({ error: { code: 'not_demo', message: 'Simulation exists only in demo mode' } })
    const message = (req.body?.message ?? '').trim()
    if (!message) return reply.code(400).send({ error: { code: 'missing', message: 'message is required' } })
    let repo = get<{ id: number }>("SELECT id FROM git_repo WHERE owner='demo' AND name='local'")
    if (!repo) {
      run(`INSERT INTO git_repo (owner, name, default_branch, created_at) VALUES ('demo','local','main',?)`, now())
      repo = get<{ id: number }>("SELECT id FROM git_repo WHERE owner='demo' AND name='local'")!
    }
    const sha = Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
    const eff = tx(() => applyCommit(repo!.id, {
      sha, html_url: `https://github.com/demo/local/commit/${sha}`,
      commit: { message, author: { name: 'demo', date: new Date().toISOString() } },
    }))
    run(`UPDATE git_repo SET last_parsed_at=?, last_status='ok',
           commit_count=(SELECT COUNT(*) FROM git_commit WHERE repo_id=?),
           matched_count=(SELECT COUNT(*) FROM git_commit WHERE repo_id=? AND issue_keys<>'[]')
         WHERE id=?`, now(), repo.id, repo.id, repo.id)
    return { ok: true, sha: sha.slice(0, 7), ...eff }
  })

  app.get<{ Querystring: { repoId?: string; matched?: string; merges?: string } }>('/api/git/commits', async (req) => ({
    commits: all(
      `SELECT c.sha, c.message, c.author, c.committed_at, c.url, c.issue_keys, r.owner, r.name,
              CASE WHEN c.is_merge = 1 OR c.message LIKE 'Merge %' OR c.message LIKE 'Merged %' THEN 1 ELSE 0 END is_merge,
              c.kind
         FROM git_commit c JOIN git_repo r ON r.id=c.repo_id
        WHERE (? = 0 OR c.repo_id = ?) AND (? = 0 OR c.issue_keys <> '[]')
          AND (? = 0 OR c.is_merge = 1 OR c.message LIKE 'Merge %' OR c.message LIKE 'Merged %')
        ORDER BY c.committed_at DESC LIMIT 100`,
      Number(req.query.repoId ?? 0), Number(req.query.repoId ?? 0),
      req.query.matched === '1' ? 1 : 0,
      req.query.merges === '1' ? 1 : 0,
    ),
  }))
}
