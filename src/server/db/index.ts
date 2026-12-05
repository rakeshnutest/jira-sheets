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

export function open(path = env.dbPath): DatabaseSync {
  if (db) return db
  mkdirSync(dirname(path), { recursive: true })
  db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous  = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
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
  prep(sql).all(...(p as never[])) as T[]

export const get = <T = Row>(sql: string, ...p: unknown[]): T | undefined =>
  prep(sql).get(...(p as never[])) as T | undefined

export const run = (sql: string, ...p: unknown[]) =>
  prep(sql).run(...(p as never[]))

export const exec = (sql: string) => handle().exec(sql)

/**
 * The single-writer transaction boundary (§12.2). All mutations funnel through
 * here, which is what lets concurrent editors (§10.6) never interleave into an
 * inconsistent state — notably the §7.8 scheduling recompute.
 */
export function tx<T>(fn: () => T): T {
  const h = handle()
  h.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    h.exec('COMMIT')
    return out
  } catch (e) {
    try { h.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw e
  }
}

export function close() {
  stmts.clear()
  if (!db) return
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
  db.close()
  db = null
}

export const now = () => Date.now()
