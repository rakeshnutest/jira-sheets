/** Config resolution — SPEC §15: CLI flag → env var → .env → default. */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function loadDotenv(file = '.env'): Record<string, string> {
  if (!existsSync(file)) return {}
  const out: Record<string, string> = {}
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
  }
  return out
}

function flags(argv = process.argv.slice(2)): Record<string, string | true> {
  const out: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a?.startsWith('--')) continue
    const key = a.slice(2)
    const eq = key.indexOf('=')
    if (eq >= 0) { out[key.slice(0, eq)] = key.slice(eq + 1); continue }
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { out[key] = next; i++ } else { out[key] = true }
  }
  return out
}

const F = flags()
const D = loadDotenv()

function pick(flag: string, envVar: string, dflt: string): string {
  const f = F[flag]
  if (typeof f === 'string' && f !== '') return f
  const e = process.env[envVar]
  if (e && e !== '') return e
  const d = D[envVar]
  if (d && d !== '') return d
  return dflt
}

function port(): number {
  const raw = pick('port', 'PORT', '8080')
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port ${JSON.stringify(raw)} — must be an integer 1-65535`)
  }
  return n
}

const dataDir = resolve(pick('data-dir', 'JIRASHEETS_DATA_DIR', './data'))

export const env = {
  port: port(),
  host: pick('host', 'HOST', '0.0.0.0'),
  dataDir,
  dbPath: resolve(dataDir, 'jirasheets.db'),
  kekPath: resolve(dataDir, '.kek'),
  jiraUrl: pick('jira-url', 'JIRASHEETS_JIRA_URL', ''),
  /** Consumed once at first boot, then stored encrypted (§6.1). */
  jiraPatBootstrap: pick('jira-pat', 'JIRASHEETS_JIRA_PAT', ''),
  /** Same treatment for the GitHub token: read once, sealed, never echoed. */
  gitTokenBootstrap: pick('git-token', 'JIRASHEETS_GIT_TOKEN', ''),
  gitUserBootstrap: pick('git-user', 'JIRASHEETS_GIT_USER', ''),
  componentBootstrap: pick('component', 'JIRASHEETS_COMPONENT', ''),
  subcomponentBootstrap: pick('subcomponent', 'JIRASHEETS_SUBCOMPONENT', ''),
  adminPassword: pick('admin-password', 'JIRASHEETS_ADMIN_PASSWORD', ''),
  kek: pick('kek', 'JIRASHEETS_KEK', ''),
  nonInteractive: F['non-interactive'] === true || process.env['CI'] === '1',
  dryRun: F['dry-run'] === true,
  nodeEnv: process.env['NODE_ENV'] ?? 'development',
}

export const isProd = env.nodeEnv === 'production'
