/**
 * Continuous Jira sync. Own process: push local edits, then pull remote
 * changes. The web server does not run this loop.
 *
 *   npm run sync:jira
 */
import { migrate } from '../db/migrate.ts'
import { all, get, run, close } from '../db/index.ts'
import { installCrashGuards, log } from '../log.ts'
import { isDemo } from '../routes/demo.ts'
import { jiraReady, pendingPushIds, pullIssues, pushFields } from '../jira/live.ts'
import { pullEpicTree } from '../jira/epictree.ts'

const INTERVAL = Number(process.env.JIRA_SYNC_MS ?? 90_000)
const PULL_BATCH = 40

function setting(key: string): string | null {
  return get<{ value: string | null }>('SELECT value FROM app_setting WHERE key=?', key)?.value ?? null
}

function saveSetting(key: string, value: string) {
  run(
    'INSERT INTO app_setting (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    key, value,
  )
}

async function cycle() {
  if (isDemo() || !jiraReady()) {
    log.info('jira sync idle', { demo: isDemo(), ready: jiraReady() })
    return
  }
  const pending = pendingPushIds()
  if (pending.length) {
    const pushed = await pushFields(pending)
    log.info('jira sync push', { rows: pending.length, ...pushed })
  }

  let cursor = Number(setting('jira_sync_pull_cursor') ?? 0) || 0
  let batch = all<{ id: number }>(
    `SELECT r.id FROM row r
      WHERE r.issue_key IS NOT NULL AND r.deleted_at IS NULL
        AND r.sync_state != 'local' AND r.id > ?
        AND NOT EXISTS (SELECT 1 FROM cell c WHERE c.row_id = r.id AND c.dirty = 1)
      ORDER BY r.id LIMIT ?`,
    cursor, PULL_BATCH,
  ).map((r) => r.id)
  if (!batch.length && cursor !== 0) {
    cursor = 0
    batch = all<{ id: number }>(
      `SELECT r.id FROM row r
        WHERE r.issue_key IS NOT NULL AND r.deleted_at IS NULL
          AND r.sync_state != 'local'
          AND NOT EXISTS (SELECT 1 FROM cell c WHERE c.row_id = r.id AND c.dirty = 1)
        ORDER BY r.id LIMIT ?`,
      PULL_BATCH,
    ).map((r) => r.id)
  }
  if (batch.length) {
    const pulled = await pullIssues(batch)
    saveSetting('jira_sync_pull_cursor', String(batch[batch.length - 1]))
    log.info('jira sync pull', { rows: batch.length, pulled: pulled.pulled, errors: pulled.errors.length })
  }

  const epicCursor = Number(setting('jira_sync_epic_cursor') ?? 0) || 0
  let wrapped = false
  let epic = get<{ id: number; issue_key: string }>(
    `SELECT id, issue_key FROM row
      WHERE level='epic' AND issue_key IS NOT NULL AND deleted_at IS NULL AND id > ?
      ORDER BY id LIMIT 1`,
    epicCursor,
  )
  if (!epic) {
    wrapped = true
    epic = get<{ id: number; issue_key: string }>(
      `SELECT id, issue_key FROM row
        WHERE level='epic' AND issue_key IS NOT NULL AND deleted_at IS NULL
        ORDER BY id LIMIT 1`,
    )
  }
  if (epic && (wrapped || epic.id !== epicCursor)) {
    try {
      const tree = await pullEpicTree(epic.id)
      saveSetting('jira_sync_epic_cursor', String(epic.id))
      log.info('jira sync tree', { issue: epic.issue_key, ...tree })
    } catch (e) {
      log.warn('jira sync tree failed', { issue: epic.issue_key, err: (e as Error).message })
    }
  }
}

let running = false
async function tick() {
  if (running) return
  running = true
  try {
    await cycle()
  } catch (e) {
    log.warn('jira sync failed', { err: (e as Error).message })
  } finally {
    running = false
  }
}

installCrashGuards()
migrate()
log.info('jira sync started', { pid: process.pid, intervalMs: INTERVAL })
void tick()
const timer = setInterval(() => void tick(), INTERVAL)

function shutdown() {
  clearInterval(timer)
  try { close() } catch { /* already closed */ }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
