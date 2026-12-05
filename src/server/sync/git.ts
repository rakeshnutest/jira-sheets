/**
 * Git parse loop. Own process: fetch commits and merged PRs, update Chia,
 * and close the matching ENG issues in Jira. The web server does not run this.
 *
 *   npm run sync:git
 */
import { migrate } from '../db/migrate.ts'
import { close } from '../db/index.ts'
import { installCrashGuards, log } from '../log.ts'
import { parseDueRepos } from '../routes/git.ts'

const INTERVAL = Number(process.env.GIT_SYNC_MS ?? 60_000)

let running = false
async function tick() {
  if (running) return
  running = true
  try {
    const n = await parseDueRepos()
    if (n) log.info('git sync pass', { repos: n })
  } catch (e) {
    log.warn('git sync failed', { err: (e as Error).message })
  } finally {
    running = false
  }
}

installCrashGuards()
migrate()
log.info('git sync started', { pid: process.pid, intervalMs: INTERVAL })
void tick()
const timer = setInterval(() => void tick(), INTERVAL)

function shutdown() {
  clearInterval(timer)
  try { close() } catch { /* already closed */ }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
