/** The single service credential — SPEC §6.1. Never readable back over HTTP. */
import { get, run, tx, now } from '../db/index.ts'
import { seal, open as unseal, loadOrCreateKek, fingerprint } from '../crypto/envelope.ts'
import { env } from '../env.ts'
import { log, registerSecret } from '../log.ts'

const { kek, created: kekCreated } = loadOrCreateKek(env.kek, env.kekPath)
export const kekWasGenerated = kekCreated

type CredRow = {
  auth_kind: string
  token_cipher: Uint8Array
  token_nonce: Uint8Array
  dek_cipher: Uint8Array
  token_fingerprint: string | null
  basic_username: string | null
  jira_name: string | null
  jira_display_name: string | null
  expires_at: number | null
  verified_at: number | null
  last_error: string | null
}

export type CredStatus = {
  configured: boolean
  baseUrl: string | null
  jiraVersion: string | null
  jiraName: string | null
  jiraDisplayName: string | null
  fingerprint: string | null
  expiresAt: number | null
  verifiedAt: number | null
  lastError: string | null
  daysToExpiry: number | null
}

export function serverInfo(): { base_url: string; jira_version: string | null } | undefined {
  return get('SELECT base_url, jira_version FROM jira_server WHERE id = 1')
}

export function status(): CredStatus {
  const srv = serverInfo()
  const c = get<CredRow>('SELECT * FROM service_credential WHERE id = 1')
  const expiresAt = c?.expires_at ?? null
  return {
    configured: !!c && !!srv,
    baseUrl: srv?.base_url ?? null,
    jiraVersion: srv?.jira_version ?? null,
    jiraName: c?.jira_name ?? null,
    jiraDisplayName: c?.jira_display_name ?? null,
    fingerprint: c?.token_fingerprint ?? null,
    expiresAt,
    verifiedAt: c?.verified_at ?? null,
    lastError: c?.last_error ?? null,
    daysToExpiry: expiresAt ? Math.floor((expiresAt - Date.now()) / 86_400_000) : null,
  }
}

/** Decrypts in memory for the duration of one request. Registers for redaction. */
export function readToken(): { token: string; authKind: string; basicUsername: string | null } | null {
  const c = get<CredRow>('SELECT * FROM service_credential WHERE id = 1')
  if (!c) return null
  const token = unseal(
    {
      cipher: Buffer.from(c.token_cipher),
      nonce: Buffer.from(c.token_nonce),
      dekCipher: Buffer.from(c.dek_cipher),
    },
    kek,
  )
  registerSecret(token)
  return { token, authKind: c.auth_kind, basicUsername: c.basic_username }
}

export function setServer(baseUrl: string, jiraVersion: string | null) {
  const clean = baseUrl.replace(/\/+$/, '')
  if (!/^https?:\/\//.test(clean)) throw new Error('Jira base URL must start with http:// or https://')
  run(
    `INSERT INTO jira_server (id, base_url, jira_version, verified_at) VALUES (1,?,?,?)
     ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,
       jira_version=excluded.jira_version, verified_at=excluded.verified_at`,
    clean, jiraVersion, now(),
  )
}

/**
 * Validate-then-replace (§6.1): the caller verifies the new token against the
 * live instance BEFORE this is called, so a bad paste can never take the app
 * offline. Records the rotation without ever storing the token itself.
 */
export function saveToken(opts: {
  token: string
  authKind?: 'pat' | 'basic'
  basicUsername?: string | null
  jiraName: string | null
  jiraDisplayName: string | null
  expiresAt?: number | null
  actorUserId?: number | null
  note?: string
}) {
  const s = seal(opts.token, kek)
  const prev = get<{ token_fingerprint: string | null }>(
    'SELECT token_fingerprint FROM service_credential WHERE id = 1',
  )
  tx(() => {
    run(
      `INSERT INTO service_credential
         (id, auth_kind, token_cipher, token_nonce, dek_cipher, token_fingerprint,
          basic_username, jira_name, jira_display_name, expires_at, rotated_at,
          rotated_by, verified_at, last_error)
       VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,NULL)
       ON CONFLICT(id) DO UPDATE SET
         auth_kind=excluded.auth_kind, token_cipher=excluded.token_cipher,
         token_nonce=excluded.token_nonce, dek_cipher=excluded.dek_cipher,
         token_fingerprint=excluded.token_fingerprint,
         basic_username=excluded.basic_username, jira_name=excluded.jira_name,
         jira_display_name=excluded.jira_display_name, expires_at=excluded.expires_at,
         rotated_at=excluded.rotated_at, rotated_by=excluded.rotated_by,
         verified_at=excluded.verified_at, last_error=NULL`,
      opts.authKind ?? 'pat', s.cipher, s.nonce, s.dekCipher, s.fingerprint,
      opts.basicUsername ?? null, opts.jiraName, opts.jiraDisplayName,
      opts.expiresAt ?? null, now(), opts.actorUserId ?? null, now(),
    )
    run(
      `INSERT INTO credential_rotation (actor_user_id, old_fingerprint, new_fingerprint, jira_name, note, at)
       VALUES (?,?,?,?,?,?)`,
      opts.actorUserId ?? null, prev?.token_fingerprint ?? null, s.fingerprint,
      opts.jiraName, opts.note ?? null, now(),
    )
  })
  registerSecret(opts.token)
  log.info('service credential saved', { fingerprint: s.fingerprint, jiraName: opts.jiraName })
}

export function recordError(message: string) {
  run('UPDATE service_credential SET last_error = ? WHERE id = 1', message.slice(0, 500))
}

export function tokenFingerprint(token: string): string {
  return fingerprint(token)
}
