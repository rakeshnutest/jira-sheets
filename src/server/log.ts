/**
 * Logging with a hard redactor — SPEC §6.1: no token ever reaches a log line.
 *
 * Redaction is by *registered value* plus by key name, deliberately NOT by
 * "looks like base64". A shape heuristic broad enough to catch a real PAT also
 * catches every filesystem path and issue key, which makes logs useless — so
 * secrets register themselves the moment they are decrypted, and the redactor
 * matches them exactly.
 */
const SENSITIVE_KEYS =
  /^(authorization|cookie|set-cookie|token|pat|password|passphrase|kek|dek|secret|token_cipher|dek_cipher)$/i

/** Credential-header values, which are secret regardless of registration. */
const HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=_.~-]{8,}/gi

const secrets = new Set<string>()

/** Call on every decrypted token before it is used. Idempotent. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 8) secrets.add(value)
}

export function forgetSecret(value: string): void {
  secrets.delete(value)
}

function scrubString(s: string): string {
  let out = s
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.split(secret).join('«redacted»')
  }
  return out.replace(HEADER_RE, (_m, scheme: string) => `${scheme} «redacted»`)
}

export function redact<T>(value: T): T {
  if (typeof value === 'string') return scrubString(value) as T
  if (value instanceof Error) return scrubString(`${value.name}: ${value.message}`) as T
  if (Array.isArray(value)) return value.map(redact) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '«redacted»' : redact(v)
    }
    return out as T
  }
  return value
}

type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 }
const MIN = ORDER[(process.env['LOG_LEVEL'] as Level) ?? 'info'] ?? 1

function emit(level: Level, msg: string, extra?: unknown) {
  if (ORDER[level] < MIN) return
  const line = {
    t: new Date().toISOString(),
    level,
    msg: redact(msg),
    ...(extra === undefined ? {} : { d: redact(extra) }),
  }
  const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout
  out.write(JSON.stringify(line) + '\n')
}

export const log = {
  debug: (m: string, d?: unknown) => emit('debug', m, d),
  info: (m: string, d?: unknown) => emit('info', m, d),
  warn: (m: string, d?: unknown) => emit('warn', m, d),
  error: (m: string, d?: unknown) => emit('error', m, d),
}

let guardsOn = false

/** One rejected background job must not exit the process and drop every user. */
export function installCrashGuards() {
  if (guardsOn) return
  guardsOn = true
  process.on('unhandledRejection', (e) => {
    log.error('unhandled rejection', { err: e instanceof Error ? e.message : String(e) })
  })
  process.on('uncaughtException', (e) => {
    log.error('uncaught exception', { err: e instanceof Error ? e.message : String(e) })
  })
}
