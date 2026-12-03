/** /healthz — what install.sh checks before claiming success (SPEC §15). */
import type { FastifyInstance } from 'fastify'
import { get } from '../db/index.ts'
import { status } from '../jira/credential.ts'
import { unresolved } from '../../../config/jira.instance.ts'

export function registerHealth(app: FastifyInstance) {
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
    if (!cred.configured) {
      return reply.code(503).send({ ok: false, reason: 'jira_not_configured', setupUrl: '/setup' })
    }
    return { ok: true }
  })
}
