/** /healthz — what install.sh checks before claiming success (SPEC §15). */
import type { FastifyInstance } from 'fastify'
import { get } from '../db/index.ts'
import { status } from '../jira/credential.ts'
import { isDemo } from './demo.ts'
import { unresolved } from '../../../config/jira.instance.ts'

/** Grouped map of every endpoint — the API documents itself at GET /api. */
const API_INDEX = {
  meta: ['GET /healthz', 'GET /readyz', 'GET /api', 'GET /api/app/bootstrap', 'GET /api/resolve?key=PROJ-460'],
  mcp: ['POST /mcp (Model Context Protocol, streamable-HTTP stateless; stdio twin: npm run mcp — docs/MCP.md)'],
  setup: ['GET /api/setup/state', 'POST /api/setup/verify', 'POST /api/setup/jira',
    'POST /api/setup/admin', 'POST /api/setup/discover', 'POST /api/setup/skip', 'POST /api/setup/git-token'],
  demo: ['POST /api/demo/reset', 'GET /api/demo/state'],
  sheets: ['GET /api/jira/components', 'POST /api/sheets', 'PATCH /api/sheets/:id', 'DELETE /api/sheets/:id',
    'GET /api/sheets/:id/rows', 'POST /api/sheets/:id/comments/clear-status',
    'POST /api/comments/clear-status', 'DELETE /api/sheets/:id/comments'],
  rows: ['POST /api/rows', 'DELETE /api/rows/:id', 'POST /api/rows/:id/text', 'PATCH /api/cells',
    'POST /api/rows/:id/stage', 'POST /api/rows/:id/commit', 'POST /api/rows/:id/pin', 'POST /api/rows/:id/blocked',
    'GET /api/rows/:id/close-gate', 'PATCH /api/rows/:id/labels', 'POST /api/rows/:id/links', 'DELETE /api/rows/:id/links',
    'GET /api/rows/:id/comments', 'POST /api/rows/:id/comments', 'DELETE /api/rows/:id/comments', 'DELETE /api/comments/:id',
    'POST /api/rows/:id/spawn', 'POST /api/rows/:id/spawn-skip'],
  scheduling: ['PATCH /api/rows/:id/schedule', 'POST /api/schedule/recompute',
    'GET /api/rows/:id/predecessor-candidates', 'POST /api/dependencies', 'DELETE /api/dependencies/:id'],
  boards: ['GET /api/board', 'GET /api/commit-board', 'GET /api/gantt', 'GET /api/highlights-removed—see /api/story',
    'GET /api/story', 'POST /api/story', 'PATCH /api/story/:id', 'DELETE /api/story/:id'],
  io: ['GET /api/export', 'GET /api/push/payloads', 'GET /api/push/mapping', 'GET /api/required-fields',
    'POST /api/push/apply', 'POST /api/push', 'POST /api/pull', 'POST /api/pull/apply', 'POST /api/git/simulate (demo)'],
  git: ['GET /api/git/status', 'PUT /api/git/token (admin)', 'POST /api/git/repos (admin)',
    'DELETE /api/git/repos/:id (admin)', 'POST /api/git/repos/:id/parse', 'PATCH /api/git/repos/:id (admin)', 'GET /api/git/commits'],
  admin: ['POST /api/admin/login', 'POST /api/admin/logout', 'GET /api/admin/session', 'PUT /api/admin/passphrase',
    'GET/PUT /api/admin/jira-connection', 'POST /api/admin/jira-connection/test',
    'GET/POST /api/admin/kpis', 'GET /api/admin/kpis/:id/usage', 'DELETE /api/admin/kpis/:id',
    'GET/POST /api/admin/labels', 'POST /api/admin/labels/bulk', 'DELETE /api/admin/labels/:id',
    'GET /api/admin/people', 'POST /api/admin/people', 'PATCH /api/admin/people/:id', 'DELETE /api/admin/people/:id',
    'GET /api/admin/fields', 'POST /api/admin/fields', 'PATCH /api/admin/fields/:id', 'DELETE /api/admin/fields/:id',
    'GET/PUT /api/admin/required-fields', 'GET/PUT /api/admin/month-labels', 'GET/PUT /api/admin/work-hours',
    'GET /api/admin/calendars', 'POST /api/admin/calendars/:id/holidays', 'DELETE /api/admin/calendars/:id/holidays/:date',
    'GET /api/admin/health', 'GET /api/admin/audit'],
}

export function registerHealth(app: FastifyInstance) {
  app.get('/api', async () => ({
    name: 'Chia', docs: 'docs/API.md', endpoints: API_INDEX,
  }))

  app.get('/healthz', async () => {
    const schema = get<{ v: number | null }>('SELECT MAX(version) v FROM schema_version')?.v ?? 0
    const cred = status()
    return {
      ok: true,
      version: '0.1.0',
      schemaVersion: schema,
      jira: {
        configured: cred.configured,
        baseUrl: cred.baseUrl,
        jiraVersion: cred.jiraVersion,
        tokenFingerprint: cred.fingerprint,
        daysToExpiry: cred.daysToExpiry,
        lastError: cred.lastError,
      },
      // §15 property 7: "installed" must never be confused with "configured".
      unresolvedPlaceholders: unresolved().length,
      uptimeS: Math.round(process.uptime()),
    }
  })

  app.get('/readyz', async (_req, reply) => {
    const cred = status()
    // Demo mode is a first-class, fully-serving state — a health checker must
    // not mark a working demo instance down just because no Jira is attached.
    if (isDemo()) return { ok: true, mode: 'demo' }
    if (!cred.configured) {
      return reply.code(503).send({ ok: false, reason: 'jira_not_configured', setupUrl: '/setup' })
    }
    return { ok: true, mode: 'connected' }
  })
}
