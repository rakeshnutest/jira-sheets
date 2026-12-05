/**
 * SQLite access — SPEC §4.
 *
 * Uses node's built-in `node:sqlite`, so JiraSheets has ZERO native
 * dependencies and `install.sh` cannot fail on a host without build tools.
 * Everything goes through this thin adapter, so swapping in better-sqlite3
 * or Postgres (§12.2) is a one-file change.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { env } from '../env.ts'
import { log } from '../log.ts'

export type Row = Record<string, unknown>

let db: DatabaseSync | null = null
let txDepth = 0

function isBusy(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return /SQLITE_BUSY|database is locked|database is busy/i.test(msg)
}

/** Several processes and several users write one file. Wait, then try again. */
function retryBusy<T>(fn: () => T): T {
  let last: unknown
  for (let i = 0; i < 6; i++) {
    try { return fn() }
    catch (e) {
      if (!isBusy(e) || txDepth > 0) throw e
      last = e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (i + 1))
    }
  }
  throw last
}

export function open(path = env.dbPath): DatabaseSync {
  if (db) return db
  mkdirSync(dirname(path), { recursive: true })
  // timeout is what node:sqlite actually waits on. The pragma alone is not enough;
  // the default is 0, so a second user saving while sync writes crashes the request.
  db = new DatabaseSync(path, { timeout: 8000, enableForeignKeyConstraints: true })
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous  = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 8000;
  `)
  log.info('db open', { path })
  return db
}

export function handle(): DatabaseSync {
  if (!db) throw new Error('db not open — call open() first')
  return db
}

/**
 * Prepared-statement cache. Parsing SQL dominates small-query cost, and the
 * app issues a finite set of distinct statements — caching them roughly
 * halves per-query overhead on the hot read paths. Cleared on close().
 */
const stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>()
function prep(sql: string) {
  let st = stmts.get(sql)
  if (!st) { st = handle().prepare(sql); stmts.set(sql, st) }
  return st
}

export const all = <T = Row>(sql: string, ...p: unknown[]): T[] =>
  retryBusy(() => prep(sql).all(...(p as never[])) as T[])

export const get = <T = Row>(sql: string, ...p: unknown[]): T | undefined =>
  retryBusy(() => prep(sql).get(...(p as never[])) as T | undefined)

export const run = (sql: string, ...p: unknown[]) =>
  retryBusy(() => prep(sql).run(...(p as never[])))

export const exec = (sql: string) => retryBusy(() => handle().exec(sql))

export const inTransaction = () => txDepth > 0

/**
 * The single-writer transaction boundary (§12.2). All mutations funnel through
 * here, which is what lets concurrent editors (§10.6) never interleave into an
 * inconsistent state — notably the §7.8 scheduling recompute.
 */
export function tx<T>(fn: () => T): T {
  // A save that also recomputes the schedule must not start a second transaction.
  // SQLite rejects that and the request dies for the person who clicked.
  if (txDepth > 0) return fn()
  return retryBusy(() => {
    const h = handle()
    h.exec('BEGIN IMMEDIATE')
    txDepth++
    try {
      const out = fn()
      h.exec('COMMIT')
      return out
    } catch (e) {
      try { h.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw e
    } finally {
      txDepth--
    }
  })
}

export function close() {
  stmts.clear()
  if (!db) return
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
  db.close()
  db = null
}

export const now = () => Date.now()
