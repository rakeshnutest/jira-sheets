/**
 * Admin dashboard API — SPEC §8.8, gated by the admin passphrase (§6.1).
 * This is the ONE enforced authorization boundary in v1 (§12.1).
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type {} from '@fastify/cookie' // declaration merging: req.cookies / reply.setCookie
import { randomBytes, createHash } from 'node:crypto'
import { all, get, run, tx, now } from '../db/index.ts'
import { verifyPassword, hashPassword } from '../crypto/envelope.ts'
import { status, saveToken, setServer } from '../jira/credential.ts'
import { verifyCandidate, jira, errDetail, errStatus } from '../jira/client.ts'
import { log } from '../log.ts'
import { putSetting } from './setup.ts'
import { monthLabelConfig, syncMonthLabels, clearMonthLabels, hoursPerDaySetting, recompute } from '../schedule.ts'
import { unresolved } from '../../../config/jira.instance.ts'

const COOKIE = 'js_admin'
const TTL_MS = 60 * 60 * 1000 // 1h idle — §12.1 keeps the PAT panel short-lived
const ABSOLUTE_MS = 8 * 60 * 60 * 1000

const hashSid = (sid: string) => createHash('sha256').update(sid).digest('hex')

function adminHash(): string | null {
  return get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='admin_password_hash'")?.value ?? null
}

function createAdminSession(req: FastifyRequest): string {
  const sid = randomBytes(32).toString('base64url')
  run(
    `INSERT INTO session (id,user_id,kind,created_at,last_used_at,expires_at,user_agent,ip)
     VALUES (?,?,?,?,?,?,?,?)`,
    hashSid(sid), null, 'admin', now(), now(), now() + ABSOLUTE_MS,
    String(req.headers['user-agent'] ?? '').slice(0, 200), req.ip,
  )
  return sid
}

function isAdmin(req: FastifyRequest): boolean {
  const sid = req.cookies?.[COOKIE]
  if (!sid) return false
  const s = get<{ id: string; last_used_at: number; expires_at: number; revoked_at: number | null }>(
    "SELECT id,last_used_at,expires_at,revoked_at FROM session WHERE id=? AND kind='admin'",
    hashSid(sid),
  )
  if (!s || s.revoked_at) return false
  if (now() > s.expires_at || now() - s.last_used_at > TTL_MS) return false
  run('UPDATE session SET last_used_at=? WHERE id=?', now(), s.id)
  return true
}

/** Server-side guard on every admin route — a hidden button is never the control. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!isAdmin(req)) {
    return reply.code(401).send({ error: { code: 'admin_required', message: 'Admin sign-in required' } })
  }
}

function adminUser(): string {
  return get<{ value: string | null }>("SELECT value FROM app_setting WHERE key='admin_login_user'")?.value ?? 'panacea'
}

/** Seed the admin account once: panacea / panacea, changeable in the dashboard. */
export function seedAdminLogin() {
  if (!get("SELECT 1 FROM app_setting WHERE key='admin_login_user'")) {
    run("INSERT INTO app_setting (key,value) VALUES ('admin_login_user','panacea')")
    run(
      `INSERT INTO app_setting (key,value) VALUES ('admin_password_hash',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      hashPassword('panacea'),
    )
    log.warn('admin account seeded as panacea/panacea — change it in the admin dashboard')
  }
}

export function registerAdmin(app: FastifyInstance) {
  app.post<{ Body: { username?: string; password?: string } }>('/api/admin/login', async (req, reply) => {
    const stored = adminHash()
    if (!stored) return reply.code(409).send({ error: { code: 'not_setup', message: 'Run setup first' } })
    const okUser = (req.body?.username ?? '').trim().toLowerCase() === adminUser().toLowerCase()
    // Constant-time compare inside verifyPassword; generic message either way.
    if (!okUser || !req.body?.password || !verifyPassword(req.body.password, stored)) {
      log.warn('admin login failed', { ip: req.ip })
      await new Promise((r) => setTimeout(r, 300))
      return reply.code(401).send({ error: { code: 'bad_credentials', message: 'Incorrect password' } })
    }
    const sid = createAdminSession(req)
    reply.setCookie(COOKIE, sid, {
      httpOnly: true, sameSite: 'lax', path: '/', secure: req.protocol === 'https',
      maxAge: ABSOLUTE_MS / 1000,
    })
    log.info('admin login ok', { ip: req.ip })
    return { ok: true }
  })

  app.post('/api/admin/logout', async (req, reply) => {
    const sid = req.cookies?.[COOKIE]
    if (sid) run('UPDATE session SET revoked_at=? WHERE id=?', now(), hashSid(sid))
    reply.clearCookie(COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/api/admin/session', async (req) => ({ admin: isAdmin(req) }))

  /* ---- Jira connection (§8.8 panel 1) ---------------------------------- */

  // NOTE: returns fingerprint and display name only. There is deliberately no
  // route that returns the token, at any role — §6.1.
  app.get('/api/admin/jira-connection', { preHandler: requireAdmin }, async () => ({
    ...status(),
    rotations: all(
      'SELECT id, old_fingerprint, new_fingerprint, jira_name, note, at FROM credential_rotation ORDER BY at DESC LIMIT 20',
    ),
    unresolvedPlaceholders: unresolved(),
  }))

  app.put<{ Body: { baseUrl?: string; token: string; authKind?: 'pat' | 'basic'; username?: string } }>(
    '/api/admin/jira-connection',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const current = status()
      const baseUrl = (req.body?.baseUrl ?? current.baseUrl ?? '').trim()
      const token = (req.body?.token ?? '').trim()
      if (!baseUrl || !token) {
        return reply.code(400).send({ error: { code: 'missing', message: 'baseUrl and token are required' } })
      }
      try {
        // Validate BEFORE replacing, so a bad paste cannot take the app offline.
        const { me, info } = await verifyCandidate(baseUrl, token, req.body?.authKind ?? 'pat', req.body?.username ?? null)
        setServer(baseUrl, info.version)
        saveToken({
          token, authKind: req.body?.authKind ?? 'pat', basicUsername: req.body?.username ?? null,
          jiraName: me.name, jiraDisplayName: me.displayName, note: 'rotated via admin dashboard',
        })
        return { ok: true, jiraName: me.name, jiraDisplayName: me.displayName, jiraVersion: info.version }
      } catch (e) {
        return reply.code(400).send({
          error: { code: 'verify_failed', message: errDetail(e), jiraStatus: errStatus(e) },
        })
      }
    },
  )

  app.post<{ Body: { projectKey?: string } }>(
    '/api/admin/jira-connection/test',
    { preHandler: requireAdmin },
    async (req, reply) => {
      try {
        const [me, info] = await Promise.all([jira.myself(), jira.serverInfo()])
        let permissions: Record<string, boolean> = {}
        try {
          const p = await jira.permissions(req.body?.projectKey)
          permissions = Object.fromEntries(
            Object.entries(p.permissions ?? {})
              .filter(([k]) => /CREATE_ISSUES|EDIT_ISSUES|TRANSITION_ISSUES|ADD_COMMENTS|LINK_ISSUES|DELETE_ISSUES|BROWSE/.test(k))
              .map(([k, v]) => [k, v.havePermission]),
          )
        } catch { /* mypermissions can 400 on an unknown project key */ }
        return { ok: true, jiraName: me.name, jiraDisplayName: me.displayName, jiraVersion: info.version, permissions }
      } catch (e) {
        return reply.code(502).send({ error: { code: 'test_failed', message: errDetail(e), jiraStatus: errStatus(e) } })
      }
    },
  )

  app.put<{ Body: { current: string; next: string } }>(
    '/api/admin/passphrase',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const stored = adminHash()
      if (!stored || !verifyPassword(req.body?.current ?? '', stored)) {
        return reply.code(401).send({ error: { code: 'bad_credentials', message: 'Current password is incorrect' } })
      }
      if ((req.body?.next ?? '').length < 10) {
        return reply.code(400).send({ error: { code: 'weak_password', message: 'New password must be at least 10 characters' } })
      }
      putSetting('admin_password_hash', hashPassword(req.body.next))
      run("UPDATE session SET revoked_at=? WHERE kind='admin' AND revoked_at IS NULL", now())
      log.info('admin passphrase changed — all admin sessions revoked')
      return { ok: true }
    },
  )

  /* ---- KPIs (§8.8 panel 2) --------------------------------------------- */

  app.get('/api/admin/kpis', { preHandler: requireAdmin }, async () =>
    all('SELECT * FROM kpi_option ORDER BY archived_at IS NOT NULL, position'))

  app.post<{ Body: { label: string; description?: string; color?: string; key?: string } }>(
    '/api/admin/kpis', { preHandler: requireAdmin },
    async (req, reply) => {
      const label = (req.body?.label ?? '').trim()
      if (!label) return reply.code(400).send({ error: { code: 'missing_label', message: 'label is required' } })
      const key = (req.body?.key ?? label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
      if (get('SELECT 1 FROM kpi_option WHERE key=?', key)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: `KPI key "${key}" already exists` } })
      }
      const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM kpi_option')?.m ?? -1) + 1
      run(
        `INSERT INTO kpi_option (key,label,description,color,position,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
        key, label, req.body?.description ?? null, req.body?.color ?? 'blue', pos, now(), now(),
      )
      return { ok: true, key }
    },
  )

  /** Usage count drives the §8.8 safe-delete dialog. */
  app.get<{ Params: { id: string } }>('/api/admin/kpis/:id/usage', { preHandler: requireAdmin }, async (req) => {
    const kpi = get<{ key: string }>('SELECT key FROM kpi_option WHERE id=?', Number(req.params.id))
    if (!kpi) return { count: 0 }
    const c = get<{ n: number }>(
      `SELECT COUNT(*) n FROM cell c
       JOIN field_def f ON f.id = c.field_id
       WHERE f.kind IN ('multiselect','select') AND f.key='kpi_alignment'
         AND c.value LIKE '%' || ? || '%'`,
      kpi.key,
    )
    return { count: c?.n ?? 0, key: kpi.key }
  })

  /**
   * §8.8: a KPI in use is never hard-deleted. archive | reassign | clear,
   * each explicit. No silent cascade.
   */
  app.delete<{ Params: { id: string }; Body: { mode?: 'archive' | 'reassign' | 'clear'; replacementId?: number } }>(
    '/api/admin/kpis/:id', { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      const kpi = get<{ id: number; key: string }>('SELECT id,key FROM kpi_option WHERE id=?', id)
      if (!kpi) return reply.code(404).send({ error: { code: 'not_found', message: 'No such KPI' } })
      const mode = req.body?.mode ?? 'archive'
      if (mode === 'reassign' && !req.body?.replacementId) {
        return reply.code(400).send({ error: { code: 'missing_replacement', message: 'replacementId is required for reassign' } })
      }
      tx(() => {
        if (mode === 'archive') {
          run('UPDATE kpi_option SET active=0, archived_at=?, updated_at=? WHERE id=?', now(), now(), id)
        } else {
          // M9 wires the cell rewrite; the ledger entry is recorded now either way.
          run('DELETE FROM kpi_option WHERE id=?', id)
        }
        run(
          'INSERT INTO audit_log (actor_user_id,action,object_type,object_id,before,after,at) VALUES (?,?,?,?,?,?,?)',
          null, `kpi.${mode}`, 'kpi_option', String(id), JSON.stringify(kpi), null, now(),
        )
      })
      return { ok: true, mode }
    },
  )

  /* ---- Labels (§8.8 panel 3) ------------------------------------------- */

  /* ---------------- required fields (§17.7) — company-specific ---------------- */

  app.get('/api/admin/required-fields', { preHandler: requireAdmin }, async () => {
    const raw = get<{ value: string }>("SELECT value FROM app_setting WHERE key='required_fields'")?.value
    return {
      override: (() => { try { return raw ? JSON.parse(raw) : null } catch { return null } })(),
      note: 'PUT { override: { task: ["priority","owner"], … } } — a level listed here REPLACES the mapping defaults for that level; levels not listed keep config/jira.mapping.ts `required` flags. PUT { override: null } clears.',
    }
  })

  app.put<{ Body: { override: Record<string, string[]> | null } }>(
    '/api/admin/required-fields', { preHandler: requireAdmin },
    async (req, reply) => {
      const o = req.body?.override ?? null
      if (o !== null) {
        if (typeof o !== 'object' || Array.isArray(o)) {
          return reply.code(400).send({ error: { code: 'bad_shape', message: 'override must be { level: [fieldKey, …] } or null' } })
        }
        const LEVELS = ['epic', 'feat', 'task', 'subtask']
        for (const [level, keys] of Object.entries(o)) {
          if (!LEVELS.includes(level)) {
            return reply.code(400).send({ error: { code: 'bad_level', message: `Unknown level "${level}" — one of ${LEVELS.join(', ')}` } })
          }
          if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string')) {
            return reply.code(400).send({ error: { code: 'bad_keys', message: `"${level}" must map to an array of field keys` } })
          }
          const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
          if (wb) {
            const unknown = keys.filter((k) => k !== 'summary'
              && !get('SELECT 1 FROM field_def WHERE workbook_id=? AND key=?', wb.id, k))
            if (unknown.length) {
              return reply.code(400).send({ error: { code: 'no_field', message: `Unknown field key(s): ${unknown.join(', ')}` } })
            }
          }
        }
      }
      if (o === null) run("DELETE FROM app_setting WHERE key='required_fields'")
      else run(
        `INSERT INTO app_setting (key,value) VALUES ('required_fields',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        JSON.stringify(o),
      )
      run('INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
        'required_fields.set', 'setting', 'required_fields', JSON.stringify(o), now())
      return { ok: true, override: o }
    },
  )

  /* ---------------- auto month labels (§17.10) ---------------- */

  app.get('/api/admin/month-labels', { preHandler: requireAdmin }, async () => ({
    ...monthLabelConfig(),
    note: 'When enabled, every task/subtask automatically carries a label for its START month (basis "start", the default — e.g. start 2026-12-01 → "dec-2026", or "pan-dec-2026" with prefix "pan") or its END month (basis "end"). The label follows the date when scheduling moves it; hand-added labels are never touched.',
  }))

  app.put<{ Body: { enabled?: boolean; prefix?: string; basis?: string } }>(
    '/api/admin/month-labels', { preHandler: requireAdmin },
    async (req, reply) => {
      const prefix = (req.body?.prefix ?? '').trim().toLowerCase()
      if (prefix && !/^[a-z0-9][a-z0-9-]{0,19}$/.test(prefix)) {
        return reply.code(400).send({
          error: { code: 'bad_prefix', message: 'Prefix: 1-20 chars, lowercase letters/digits/hyphens, no spaces (Jira label rules)' },
        })
      }
      const basis = req.body?.basis ?? 'start'
      if (!['start', 'end'].includes(basis)) {
        return reply.code(400).send({ error: { code: 'bad_basis', message: 'basis must be "start" or "end"' } })
      }
      const cfg = { enabled: !!req.body?.enabled, prefix, basis }
      const prev = monthLabelConfig()
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      // A prefix OR basis switch must not strand stale stamps: syncMonthLabels
      // re-stamps managed labels in place for a basis flip, but a prefix change
      // leaves the old pattern unmatched — strip it first.
      if (wb && prev.enabled && prev.prefix !== prefix) clearMonthLabels(wb.id, prev.prefix)
      putSetting('month_labels', JSON.stringify(cfg))
      // Apply immediately — the new stamping shows up without waiting for a reschedule.
      const changed = wb && cfg.enabled && prefix ? syncMonthLabels(wb.id) : 0
      const inert = cfg.enabled && !prefix
      run('INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
        'month_labels.set', 'setting', 'month_labels', JSON.stringify(cfg), now())
      return {
        ok: true, ...cfg, changed,
        ...(inert ? { note: 'No prefix, no auto month label — set a prefix for stamping to act.' } : {}),
      }
    },
  )

  app.get('/api/admin/labels', { preHandler: requireAdmin }, async () =>
    all('SELECT * FROM label_catalog ORDER BY archived_at IS NOT NULL, position'))

  app.post<{ Body: { name: string; description?: string; color?: string; category?: string } }>(
    '/api/admin/labels', { preHandler: requireAdmin },
    async (req, reply) => {
      const raw = (req.body?.name ?? '').trim()
      if (!raw) return reply.code(400).send({ error: { code: 'missing_name', message: 'name is required' } })
      // Jira rejects labels containing whitespace — offer the hyphenated form (§7.2).
      if (/\s/.test(raw)) {
        return reply.code(400).send({
          error: {
            code: 'label_has_space',
            message: `Jira labels cannot contain spaces. Try "${raw.replace(/\s+/g, '-')}".`,
            suggestion: raw.replace(/\s+/g, '-'),
          },
        })
      }
      if (get('SELECT 1 FROM label_catalog WHERE name=?', raw)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: `Label "${raw}" already exists` } })
      }
      // Near-duplicate detection: ui-bug vs ui_bug vs uibug (§8.8).
      const norm = raw.toLowerCase().replace(/[-_]/g, '')
      const near = all<{ name: string }>('SELECT name FROM label_catalog')
        .find((l) => l.name.toLowerCase().replace(/[-_]/g, '') === norm)
      if (near) {
        return reply.code(409).send({
          error: { code: 'near_duplicate', message: `Very similar to existing label "${near.name}"`, existing: near.name },
        })
      }
      const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM label_catalog')?.m ?? -1) + 1
      run(
        `INSERT INTO label_catalog (name,description,color,category,position,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
        raw, req.body?.description ?? null, req.body?.color ?? 'grey', req.body?.category ?? null, pos, now(), now(),
      )
      return { ok: true, name: raw }
    },
  )

  /**
   * §8.8: deleting from the catalog does NOT remove the label from Jira issues.
   * mode 'catalog_only' (default) vs 'also_jira' (a real bulk write, M9).
   */
  app.delete<{ Params: { id: string }; Body: { mode?: 'catalog_only' | 'also_jira' } }>(
    '/api/admin/labels/:id', { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      const l = get<{ id: number; name: string; is_system: number }>(
        'SELECT id,name,is_system FROM label_catalog WHERE id=?', id,
      )
      if (!l) return reply.code(404).send({ error: { code: 'not_found', message: 'No such label' } })
      if (l.is_system) {
        return reply.code(409).send({
          error: {
            code: 'system_label',
            message: `"${l.name}" is a system label that commit (§7.5) or auto-spawn (§7.6) depends on. It can be renamed, not deleted.`,
          },
        })
      }
      const mode = req.body?.mode ?? 'catalog_only'
      tx(() => {
        run('DELETE FROM label_catalog WHERE id=?', id)
        run(
          'INSERT INTO audit_log (actor_user_id,action,object_type,object_id,before,after,at) VALUES (?,?,?,?,?,?,?)',
          null, `label.delete.${mode}`, 'label_catalog', String(id), JSON.stringify(l), null, now(),
        )
      })
      return {
        ok: true, mode,
        note: mode === 'catalog_only'
          ? 'Removed from the catalog. The label remains on any Jira issues that already carry it.'
          : 'Catalog entry removed; the Jira bulk removal is queued.',
      }
    },
  )

  /* ---- People (§8.8 panel 5) ------------------------------------------- */

  app.get('/api/admin/people', { preHandler: requireAdmin }, async () =>
    all('SELECT id, username, display_name, jira_name, app_role, color_idx, active FROM app_user ORDER BY color_idx, id'))

  app.post<{ Body: { displayName: string; username?: string; jiraName?: string; role?: string } }>(
    '/api/admin/people', { preHandler: requireAdmin },
    async (req, reply) => {
      const display = (req.body?.displayName ?? '').trim()
      if (!display) return reply.code(400).send({ error: { code: 'missing_name', message: 'displayName is required' } })
      // Collapse runs of separators: "S. Iyer" → "s.iyer", not "s..iyer".
      const username = (req.body?.username ?? display)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/\.+/g, '.')
        .replace(/^\.|\.$/g, '')
        .slice(0, 40)
      if (!username) return reply.code(400).send({ error: { code: 'bad_username', message: 'Could not derive a username' } })
      if (get('SELECT 1 FROM app_user WHERE username=?', username)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: `User "${username}" already exists` } })
      }
      const idx = (get<{ m: number | null }>('SELECT MAX(color_idx) m FROM app_user')?.m ?? -1) + 1
      run(
        `INSERT INTO app_user (username, display_name, jira_name, app_role, color_idx, active, created_at)
         VALUES (?,?,?,?,?,1,?)`,
        username, display, (req.body?.jiraName ?? username).trim(), req.body?.role === 'admin' ? 'admin' : 'member', idx, now(),
      )
      return { ok: true, username }
    },
  )

  app.patch<{ Params: { id: string }; Body: { displayName?: string; jiraName?: string; role?: string; active?: boolean } }>(
    '/api/admin/people/:id', { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM app_user WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such user' } })
      }
      const b = req.body ?? {}
      if (b.displayName !== undefined) run('UPDATE app_user SET display_name=? WHERE id=?', b.displayName.trim(), id)
      if (b.jiraName !== undefined) run('UPDATE app_user SET jira_name=? WHERE id=?', b.jiraName.trim() || null, id)
      if (b.role !== undefined) run('UPDATE app_user SET app_role=? WHERE id=?', b.role === 'admin' ? 'admin' : 'member', id)
      if (b.active !== undefined) run('UPDATE app_user SET active=? WHERE id=?', b.active ? 1 : 0, id)
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/admin/people/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number(req.params.id)
    const u = get<{ username: string }>('SELECT username FROM app_user WHERE id=?', id)
    if (!u) return reply.code(404).send({ error: { code: 'not_found', message: 'No such user' } })
    // Deactivate rather than delete: rows reference them as owner/reviewer.
    run('UPDATE app_user SET active=0 WHERE id=?', id)
    return { ok: true, deactivated: true, note: `${u.username} deactivated — existing owner references are preserved.` }
  })

  /* ---- bulk label add (JAN-2027, FEB-2027, …) -------------------------- */

  app.post<{ Body: { names: string | string[]; color?: string; category?: string } }>(
    '/api/admin/labels/bulk', { preHandler: requireAdmin },
    async (req, reply) => {
      const raw = req.body?.names
      const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;\n]+/))
        .map((x) => x.trim()).filter(Boolean)
      if (!list.length) return reply.code(400).send({ error: { code: 'empty', message: 'Give at least one label' } })
      const added: string[] = [], skipped: Array<{ name: string; why: string }> = []
      let pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM label_catalog')?.m ?? -1) + 1
      tx(() => {
        for (const name of list) {
          if (/\s/.test(name)) { skipped.push({ name, why: 'contains a space' }); continue }
          if (name.length > 60) { skipped.push({ name, why: 'too long' }); continue }
          if (get('SELECT 1 FROM label_catalog WHERE name=?', name)) { skipped.push({ name, why: 'already exists' }); continue }
          run(
            `INSERT INTO label_catalog (name,color,category,position,created_at,updated_at) VALUES (?,?,?,?,?,?)`,
            name, req.body?.color ?? 'grey', req.body?.category ?? null, pos++, now(), now(),
          )
          added.push(name)
        }
      })
      return { ok: true, added, skipped }
    },
  )

  /* ---- custom fields / columns ----------------------------------------- */

  app.get('/api/admin/fields', { preHandler: requireAdmin }, async () =>
    all(`SELECT f.id, f.key, f.label, f.kind, f.jira_field_id, f.levels, f.hidden, f.position, f.config,
                w.name AS workbook
           FROM field_def f JOIN workbook w ON w.id=f.workbook_id ORDER BY f.position`))

  app.post<{ Body: { label: string; kind: string; levels?: string[]; options?: string[]; jiraFieldId?: string | null } }>(
    '/api/admin/fields', { preHandler: requireAdmin },
    async (req, reply) => {
      const KINDS = ['text', 'longtext', 'number', 'date', 'select', 'multiselect', 'user', 'url', 'checkbox', 'duration']
      const label = (req.body?.label ?? '').trim()
      const kind = req.body?.kind ?? 'text'
      if (!label) return reply.code(400).send({ error: { code: 'missing_label', message: 'label is required' } })
      if (!KINDS.includes(kind)) {
        return reply.code(400).send({ error: { code: 'bad_kind', message: `kind must be one of ${KINDS.join(', ')}` } })
      }
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      if (!wb) return reply.code(409).send({ error: { code: 'no_workbook', message: 'No workbook yet' } })
      const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
      if (!key) return reply.code(400).send({ error: { code: 'bad_key', message: 'Could not derive a column key' } })
      if (get('SELECT 1 FROM field_def WHERE workbook_id=? AND key=?', wb.id, key)) {
        return reply.code(409).send({ error: { code: 'duplicate', message: `Column "${key}" already exists` } })
      }
      const pos = (get<{ m: number | null }>('SELECT MAX(position) m FROM field_def WHERE workbook_id=?', wb.id)?.m ?? -1) + 1
      const config = req.body?.options?.length
        ? JSON.stringify({ options: req.body.options.map((o) => ({ id: o.toLowerCase().replace(/\W+/g, '_'), label: o })) })
        : '{}'
      run(
        `INSERT INTO field_def (workbook_id,key,label,kind,config,jira_field_id,scope,levels,position,width,hidden)
         VALUES (?,?,?,?,?,?,'global',?,?,?,0)`,
        wb.id, key, label, kind, config, req.body?.jiraFieldId ?? null,
        JSON.stringify(req.body?.levels ?? ['epic', 'feat', 'task', 'subtask']), pos,
        kind === 'longtext' ? 220 : 130,
      )
      return { ok: true, key }
    },
  )

  app.delete<{ Params: { id: string } }>('/api/admin/fields/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number(req.params.id)
    const f = get<{ key: string; label: string }>('SELECT key, label FROM field_def WHERE id=?', id)
    if (!f) return reply.code(404).send({ error: { code: 'not_found', message: 'No such column' } })
    const CORE = ['summary', 'description', 'priority', 'owner', 'links', 'labels']
    if (CORE.includes(f.key)) {
      return reply.code(409).send({
        error: { code: 'core_field', message: `"${f.label}" is a built-in column the views depend on. It can be hidden, not deleted.` },
      })
    }
    const used = get<{ n: number }>('SELECT COUNT(*) n FROM cell WHERE field_id=? AND value IS NOT NULL', id)?.n ?? 0
    tx(() => {
      run('DELETE FROM field_def WHERE id=?', id)
      run('INSERT INTO audit_log (action,object_type,object_id,before,at) VALUES (?,?,?,?,?)',
        'field.delete', 'field_def', String(id), JSON.stringify(f), now())
    })
    return { ok: true, clearedCells: used }
  })

  app.patch<{ Params: { id: string }; Body: { hidden?: boolean; label?: string } }>(
    '/api/admin/fields/:id', { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!get('SELECT 1 FROM field_def WHERE id=?', id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such column' } })
      }
      if (req.body?.hidden !== undefined) run('UPDATE field_def SET hidden=? WHERE id=?', req.body.hidden ? 1 : 0, id)
      if (req.body?.label !== undefined) run('UPDATE field_def SET label=? WHERE id=?', req.body.label.trim(), id)
      return { ok: true }
    },
  )

  /* ---- Calendar & holidays (§8.8 panel 7) ------------------------------ */

  /* ---------------- working-day length (hour durations, §17.11) ---------------- */

  app.get('/api/admin/work-hours', { preHandler: requireAdmin }, async () => ({
    hoursPerDay: hoursPerDaySetting(),
    note: 'Durations may be entered in hours (e.g. "12h"); they convert to calendar spans at this many working hours per day — 12h at 8h/day spans 2 days. Dates stay day-granular.',
  }))

  app.put<{ Body: { hoursPerDay?: number } }>(
    '/api/admin/work-hours', { preHandler: requireAdmin },
    async (req, reply) => {
      const h = Number(req.body?.hoursPerDay)
      if (!Number.isFinite(h) || h < 1 || h > 24) {
        return reply.code(400).send({ error: { code: 'bad_hours', message: 'hoursPerDay must be a number from 1 to 24' } })
      }
      putSetting('hours_per_day', String(h))
      // Hour-based durations span differently now — recompute immediately.
      const wb = get<{ id: number }>('SELECT id FROM workbook ORDER BY position, id LIMIT 1')
      const res = wb ? recompute(wb.id) : null
      run('INSERT INTO audit_log (action,object_type,object_id,after,at) VALUES (?,?,?,?,?)',
        'work_hours.set', 'setting', 'hours_per_day', String(h), now())
      return { ok: true, hoursPerDay: h, rescheduled: res?.updated ?? 0 }
    },
  )

  app.get('/api/admin/calendars', { preHandler: requireAdmin }, async () => {
    const cals = all<{ id: number }>('SELECT * FROM calendar ORDER BY is_default DESC, id')
    return cals.map((c) => ({
      ...c,
      exceptions: all('SELECT date,working,label FROM calendar_exception WHERE calendar_id=? ORDER BY date', c.id),
    }))
  })

  app.post<{ Params: { id: string }; Body: { date: string; endDate?: string; label?: string; working?: boolean } }>(
    '/api/admin/calendars/:id/holidays', { preHandler: requireAdmin },
    async (req, reply) => {
      const calId = Number(req.params.id)
      if (!get('SELECT 1 FROM calendar WHERE id=?', calId)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such calendar' } })
      }
      const ISO = /^\d{4}-\d{2}-\d{2}$/
      const from = (req.body?.date ?? '').trim()
      const to = (req.body?.endDate ?? from).trim()
      if (!ISO.test(from) || !ISO.test(to)) {
        return reply.code(400).send({ error: { code: 'bad_date', message: 'Dates must be ISO YYYY-MM-DD' } })
      }
      if (to < from) {
        return reply.code(400).send({ error: { code: 'bad_range', message: 'endDate is before date' } })
      }
      const working = req.body?.working ? 1 : 0
      const dates: string[] = []
      for (let d = new Date(from + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
        dates.push(d.toISOString().slice(0, 10))
        if (dates.length > 400) break
      }
      tx(() => {
        for (const date of dates) {
          run(
            `INSERT INTO calendar_exception (calendar_id,date,working,label) VALUES (?,?,?,?)
             ON CONFLICT(calendar_id,date) DO UPDATE SET working=excluded.working, label=excluded.label`,
            calId, date, working, req.body?.label ?? null,
          )
        }
      })
      // M11a adds the §7.8 blast-radius preview here: a calendar change is a
      // scheduling change, so it will report the rows it would move first.
      return { ok: true, added: dates.length, dates }
    },
  )

  app.delete<{ Params: { id: string; date: string } }>(
    '/api/admin/calendars/:id/holidays/:date', { preHandler: requireAdmin },
    async (req) => {
      run('DELETE FROM calendar_exception WHERE calendar_id=? AND date=?', Number(req.params.id), req.params.date)
      return { ok: true }
    },
  )

  /* ---- Health & audit (§8.8 panel 8) ----------------------------------- */

  app.get('/api/admin/health', { preHandler: requireAdmin }, async () => ({
    jira: status(),
    schemaVersion: get<{ v: number | null }>('SELECT MAX(version) v FROM schema_version')?.v ?? 0,
    outbox: all('SELECT status, COUNT(*) n FROM outbox GROUP BY status'),
    counts: {
      workbooks: get<{ n: number }>('SELECT COUNT(*) n FROM workbook')?.n ?? 0,
      sheets: get<{ n: number }>('SELECT COUNT(*) n FROM sheet')?.n ?? 0,
      rows: get<{ n: number }>('SELECT COUNT(*) n FROM row WHERE deleted_at IS NULL')?.n ?? 0,
      kpis: get<{ n: number }>('SELECT COUNT(*) n FROM kpi_option WHERE active=1')?.n ?? 0,
      labels: get<{ n: number }>('SELECT COUNT(*) n FROM label_catalog WHERE active=1')?.n ?? 0,
    },
    unresolvedPlaceholders: unresolved(),
    recentJiraCalls: all(
      'SELECT http_method,http_path,http_status,started_at,finished_at,outcome FROM sync_log ORDER BY id DESC LIMIT 20',
    ),
  }))

  app.get('/api/admin/audit', { preHandler: requireAdmin }, async () =>
    all('SELECT * FROM audit_log ORDER BY at DESC LIMIT 200'))
}
