/** First-run wizard — SPEC §6.1, §15. Validate-then-replace throughout. */
import type { FastifyInstance } from 'fastify'
import { env } from '../env.ts'
import { log } from '../log.ts'
import { get, run, now } from '../db/index.ts'
import { hashPassword } from '../crypto/envelope.ts'
import { status, saveToken, setServer } from '../jira/credential.ts'
import { verifyCandidate, errDetail, errStatus } from '../jira/client.ts'
import { discover } from '../jira/discover.ts'
import { ensureWorkbook } from '../workbook.ts'

function setting(key: string): string | null {
  return get<{ value: string | null }>('SELECT value FROM app_setting WHERE key = ?', key)?.value ?? null
}
export function putSetting(key: string, value: string) {
  run(
    'INSERT INTO app_setting (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    key, value,
  )
}
export const adminConfigured = () => !!setting('admin_password_hash')

export function registerSetup(app: FastifyInstance) {
  app.get('/api/setup/state', async () => {
    const cred = status()
    return {
      jiraConfigured: cred.configured,
      adminConfigured: adminConfigured(),
      complete: cred.configured && adminConfigured(),
      baseUrl: cred.baseUrl,
      jiraVersion: cred.jiraVersion,
      jiraName: cred.jiraName,
      jiraDisplayName: cred.jiraDisplayName,
      // A bootstrap PAT from env/flag is consumed once, never shown (§6.1).
      bootstrapTokenPresent: !!env.jiraPatBootstrap,
      bootstrapUrl: env.jiraUrl || null,
      projectKey: setting('bootstrap_project_key'),
      accountEmail: setting('jira_account_email'),
    }
  })

  /** Verify a candidate without persisting — the "validate" half. */
  app.post<{ Body: { baseUrl?: string; token?: string; authKind?: 'pat' | 'basic'; username?: string } }>(
    '/api/setup/verify',
    async (req, reply) => {
      const baseUrl = (req.body?.baseUrl ?? env.jiraUrl).trim()
      const token = (req.body?.token ?? env.jiraPatBootstrap).trim()
      if (!baseUrl) return reply.code(400).send({ error: { code: 'missing_base_url', message: 'Jira base URL is required' } })
      if (!token) return reply.code(400).send({ error: { code: 'missing_token', message: 'A Jira PAT is required' } })
      try {
        const { me, info } = await verifyCandidate(baseUrl, token, req.body?.authKind ?? 'pat', req.body?.username ?? null)
        return {
          ok: true,
          jiraName: me.name,
          jiraDisplayName: me.displayName,
          jiraVersion: info.version,
          deploymentType: info.deploymentType ?? null,
        }
      } catch (e) {
        return reply.code(400).send({
          error: { code: 'verify_failed', message: errDetail(e), jiraStatus: errStatus(e) },
        })
      }
    },
  )

  /** Persist only after a successful verify. */
  app.post<{ Body: { baseUrl?: string; token?: string; authKind?: 'pat' | 'basic'; username?: string; projectKey?: string; email?: string; component?: string; subcomponent?: string } }>(
    '/api/setup/jira',
    async (req, reply) => {
      const baseUrl = (req.body?.baseUrl ?? env.jiraUrl).trim()
      const token = (req.body?.token ?? env.jiraPatBootstrap).trim()
      if (!baseUrl || !token) {
        return reply.code(400).send({ error: { code: 'missing', message: 'baseUrl and token are required' } })
      }
      try {
        const { me, info } = await verifyCandidate(baseUrl, token, req.body?.authKind ?? 'pat', req.body?.username ?? null)
        setServer(baseUrl, info.version)
        saveToken({
          token,
          authKind: req.body?.authKind ?? 'pat',
          basicUsername: req.body?.username ?? null,
          jiraName: me.name,
          jiraDisplayName: me.displayName,
          note: 'initial setup',
        })
        if (req.body?.projectKey) putSetting('bootstrap_project_key', req.body.projectKey.trim().toUpperCase())
        // Recorded for display and as the Basic-auth username if the instance
        // predates PATs. Never used as a credential on its own.
        if (req.body?.email) putSetting('jira_account_email', req.body.email.trim())
        // Default Component / Sub-component: stamped onto every new epic, and
        // inherited down from there (§5.7) unless a row overrides.
        if (req.body?.component) putSetting('default_component', req.body.component.trim())
        if (req.body?.subcomponent) putSetting('default_subcomponent', req.body.subcomponent.trim())
        ensureWorkbook()
        return { ok: true, jiraName: me.name, jiraDisplayName: me.displayName, jiraVersion: info.version }
      } catch (e) {
        return reply.code(400).send({
          error: { code: 'verify_failed', message: errDetail(e), jiraStatus: errStatus(e) },
        })
      }
    },
  )

  app.post<{ Body: { password?: string } }>('/api/setup/admin', async (req, reply) => {
    const pw = req.body?.password ?? env.adminPassword
    if (!pw || pw.length < 10) {
      return reply.code(400).send({
        error: { code: 'weak_password', message: 'Admin password must be at least 10 characters' },
      })
    }
    if (adminConfigured()) {
      return reply.code(409).send({
        error: { code: 'already_set', message: 'Admin password is already set — change it in the admin dashboard' },
      })
    }
    putSetting('admin_password_hash', hashPassword(pw))
    putSetting('admin_password_set_at', String(now()))
    log.info('admin password set')
    return { ok: true }
  })

  /** Runs §6.3 discovery and reports what remains unresolved (§14). */
  app.post<{ Body: { projectKey?: string } }>('/api/setup/discover', async (req, reply) => {
    const cred = status()
    if (!cred.configured) {
      return reply.code(503).send({ error: { code: 'jira_not_configured', message: 'Configure Jira first' } })
    }
    const projectKey = (req.body?.projectKey ?? setting('bootstrap_project_key') ?? '').trim() || undefined
    try {
      const d = await discover(projectKey)
      return {
        ok: true,
        projectKey: projectKey ?? null,
        fieldCount: d.fields.length,
        specialFields: d.specialFields,
        customFieldGuesses: d.customFieldGuesses,
        issueTypeGuesses: d.issueTypeGuesses,
        issueTypes: d.issueTypes.map((t) => ({ id: t.id, name: t.name, subtask: t.subtask })),
        statusGuesses: d.statusGuesses,
        statuses: d.statuses,
        linkTypes: d.linkTypes,
        linkTypeGuesses: d.linkTypeGuesses,
        boards: d.boards,
      }
    } catch (e) {
      return reply.code(502).send({
        error: { code: 'discover_failed', message: errDetail(e), jiraStatus: errStatus(e) },
      })
    }
  })
}
