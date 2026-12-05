/** JiraSheets server — SPEC §11, §15. */
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { randomBytes } from 'node:crypto'
import { env, isProd } from './env.ts'
import { installCrashGuards, log } from './log.ts'
import { open, close, get, run, now } from './db/index.ts'
import { migrate } from './db/migrate.ts'
import { status, saveToken, setServer, kekWasGenerated } from './jira/credential.ts'
import { verifyCandidate, errDetail } from './jira/client.ts'
import { hashPassword } from './crypto/envelope.ts'
import { registerHealth } from './routes/health.ts'
import { registerSetup, adminConfigured, putSetting } from './routes/setup.ts'
import { registerAdmin, requireAdmin, seedAdminLogin } from './routes/admin.ts'
import { registerGit, bootstrapGitToken } from './routes/git.ts'
import { startWorkers, stopWorkers } from './workers.ts'
import { registerStatic } from './routes/static.ts'
import { registerDemo } from './routes/demo.ts'
import { registerData } from './routes/data.ts'
import { registerMutate } from './routes/mutate.ts'
import { registerMcp } from './routes/mcp.ts'
import { unresolved } from '../../config/jira.instance.ts'

/**
 * Consume bootstrap values from env/flags exactly once (§6.1). After this the
 * database is the source of truth, and the env var can be removed.
 */
async function consumeBootstrap() {
  if (!adminConfigured() && env.adminPassword) {
    putSetting('admin_password_hash', hashPassword(env.adminPassword))
    putSetting('admin_password_set_at', String(now()))
    log.info('admin password set from bootstrap value')
  }
  const cred = status()
  if (cred.configured || !env.jiraUrl || !env.jiraPatBootstrap) return
  try {
    const { me, info } = await verifyCandidate(env.jiraUrl, env.jiraPatBootstrap)
    setServer(env.jiraUrl, info.version)
    saveToken({ token: env.jiraPatBootstrap, jiraName: me.name, jiraDisplayName: me.displayName, note: 'bootstrap' })
    log.info('jira connection configured from bootstrap values', { jiraName: me.name, jiraVersion: info.version })
  } catch (e) {
    // Non-fatal: the wizard can still do this interactively.
    log.warn('bootstrap Jira verification failed — finish setup in the browser', { reason: errDetail(e) })
  }
}

export async function build() {
  const app = Fastify({
    logger: false,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  })

  await app.register(cookie, { secret: process.env['JIRASHEETS_COOKIE_SECRET'] ?? randomBytes(32).toString('hex') })

  app.addHook('onRequest', async (req, reply) => {
    // Hardening headers. No external hosts are ever needed, so the CSP is
    // self-only — which also means a compromised dependency cannot phone home.
    reply.header('x-content-type-options', 'nosniff')
    reply.header('x-frame-options', 'DENY')
    reply.header('referrer-policy', 'no-referrer')
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
    if (isProd) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains')
    void req
  })

  app.setErrorHandler((err: unknown, req, reply) => {
    const e = err as { message?: string; statusCode?: number }
    const message = e?.message ?? 'Unknown error'
    log.error('request failed', { method: req.method, url: req.url, err: message })
    if (reply.sent) return
    const code = e?.statusCode && e.statusCode >= 400 ? e.statusCode : 500
    reply.code(code).send({
      error: {
        code: code === 500 ? 'internal' : 'request_failed',
        // Never leak internals to the client; the detail is in the log.
        message: code === 500 ? 'Internal error' : message,
      },
    })
  })

  registerHealth(app)
  registerSetup(app)
  registerDemo(app)
  registerData(app)
  registerMutate(app)
  registerAdmin(app)
  registerGit(app, requireAdmin)
  registerMcp(app)   // MCP endpoint rides on everything registered above
  registerStatic(app)

  return app
}

async function main() {
  installCrashGuards()
  open()
  const m = migrate()
  if (m.applied.length) log.info('migrations applied', { versions: m.applied, schemaVersion: m.version })

  if (kekWasGenerated) {
    log.warn(`KEK generated at ${env.kekPath} — BACK THIS UP. Losing it means re-entering the Jira PAT.`)
  }

  await consumeBootstrap()
  // Component defaults may arrive at boot (env/flag) like the tokens do.
  if (env.componentBootstrap) putSetting('default_component', env.componentBootstrap)
  if (env.subcomponentBootstrap) putSetting('default_subcomponent', env.subcomponentBootstrap)
  await bootstrapGitToken()
  seedAdminLogin()

  const app = await build()
  // backlog: absorb connection bursts (hundreds of first-time clients at
  // once) instead of dropping SYNs; the OS clamps to its own somaxconn.
  await app.listen({ port: env.port, host: env.host, backlog: 1024 })

  const cred = status()
  const todo = unresolved().length
  const shown = env.host === '0.0.0.0' ? 'localhost' : env.host
  log.info('JiraSheets listening', {
    url: `http://${shown}:${env.port}`,
    jiraConfigured: cred.configured,
    adminConfigured: adminConfigured(),
    unresolvedPlaceholders: todo,
  })
  // §15 property 7: never let "running" be mistaken for "configured".
  if (!cred.configured || !adminConfigured()) {
    log.warn(`Setup is incomplete — open http://${shown}:${env.port}/ to finish it`)
  } else if (todo > 0) {
    log.warn(`${todo} Jira ids are still unresolved — run \`npm run jira:doctor\` or use the admin dashboard`)
  }

  startWorkers()

  const shutdown = async (sig: string) => {
    log.info('shutting down', { signal: sig })
    stopWorkers()
    try { await app.close() } finally { close() }
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    log.error('failed to start', { err: e instanceof Error ? e.message : String(e) })
    process.exit(1)
  })
}
