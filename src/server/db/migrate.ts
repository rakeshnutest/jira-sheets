/** Numbered migrations — SPEC §4: refuse to boot on an unknown-future schema. */
import { readdirSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { open, handle, all, run, get, tx } from './index.ts'
import { env } from '../env.ts'
import { log } from '../log.ts'

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations')

type Mig = { version: number; name: string; sql: string }

function discover(): Mig[] {
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => {
      const m = /^(\d+)_(.+)\.sql$/.exec(f)
      if (!m) throw new Error(`Bad migration filename: ${f} (expected NNN_name.sql)`)
      return { version: Number(m[1]), name: m[2]!, sql: readFileSync(join(DIR, f), 'utf8') }
    })
    .sort((a, b) => a.version - b.version)
}

export function backup(): string | null {
  if (!existsSync(env.dbPath)) return null
  const dir = resolve(env.dataDir, 'backups')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const to = join(dir, `data-${stamp}.db`)
  handle().exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`)
  return to
}

export function migrate(): { applied: number[]; version: number } {
  open()
  handle().exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL
  )`)

  const have = new Set(all<{ version: number }>('SELECT version FROM schema_version').map((r) => r.version))
  const migs = discover()
  const highestKnown = migs.at(-1)?.version ?? 0
  const current = get<{ v: number | null }>('SELECT MAX(version) v FROM schema_version')?.v ?? 0

  // §4: a database written by a newer build must not be silently downgraded.
  if (current > highestKnown) {
    throw new Error(
      `Database schema is v${current} but this build only knows v${highestKnown}. ` +
      `Refusing to start — upgrade the app, or restore a backup from ${resolve(env.dataDir, 'backups')}.`,
    )
  }

  const pending = migs.filter((m) => !have.has(m.version))
  if (pending.length === 0) return { applied: [], version: current }

  if (current > 0) {
    const b = backup()
    if (b) log.info('pre-migration backup', { path: b })
  }

  const applied: number[] = []
  for (const m of pending) {
    tx(() => {
      handle().exec(m.sql)
      run('INSERT INTO schema_version (version, name, applied_at) VALUES (?,?,?)', m.version, m.name, Date.now())
    })
    applied.push(m.version)
    log.info('migration applied', { version: m.version, name: m.name })
  }
  return { applied, version: migs.at(-1)!.version }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = migrate()
  console.log(r.applied.length ? `applied: ${r.applied.join(', ')} → schema v${r.version}` : `up to date at schema v${r.version}`)
}
