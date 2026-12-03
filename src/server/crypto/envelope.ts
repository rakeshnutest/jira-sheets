/**
 * Envelope encryption for the Jira service PAT — SPEC §6.1.
 *
 *   token --AES-256-GCM--> token_cipher     with a per-record DEK
 *   DEK   --AES-256-GCM--> dek_cipher       with the server KEK
 *
 * SQLite holds ciphertext only. Plaintext exists in process memory for the
 * duration of one outbound Jira request. A stolen DB file is useless without
 * the KEK, which is why the KEK must not live on the database volume.
 */
import {
  createCipheriv, createDecipheriv, randomBytes,
  scryptSync, timingSafeEqual, createHash,
} from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'

const ALG = 'aes-256-gcm'

export type Sealed = { cipher: Buffer; nonce: Buffer; dekCipher: Buffer; fingerprint: string }

function aesSeal(plain: Buffer, key: Buffer) {
  const nonce = randomBytes(12)
  const c = createCipheriv(ALG, key, nonce)
  const body = Buffer.concat([c.update(plain), c.final()])
  return { nonce, blob: Buffer.concat([body, c.getAuthTag()]) }
}

function aesOpen(blob: Buffer, key: Buffer, nonce: Buffer): Buffer {
  const tag = blob.subarray(blob.length - 16)
  const body = blob.subarray(0, blob.length - 16)
  const d = createDecipheriv(ALG, key, nonce)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(body), d.final()])
}

/** sha256 prefix — answers "is this the same token?" without ever decrypting. */
export function fingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)
}

export function seal(token: string, kek: Buffer): Sealed {
  const dek = randomBytes(32)
  const t = aesSeal(Buffer.from(token, 'utf8'), dek)
  const k = aesSeal(dek, kek)
  dek.fill(0)
  return {
    cipher: t.blob,
    nonce: Buffer.concat([t.nonce, k.nonce]), // 24 bytes: token nonce || dek nonce
    dekCipher: k.blob,
    fingerprint: fingerprint(token),
  }
}

export function open(s: Omit<Sealed, 'fingerprint'>, kek: Buffer): string {
  const tokenNonce = s.nonce.subarray(0, 12)
  const dekNonce = s.nonce.subarray(12, 24)
  const dek = aesOpen(s.dekCipher, kek, dekNonce)
  try {
    return aesOpen(s.cipher, dek, tokenNonce).toString('utf8')
  } finally {
    dek.fill(0)
  }
}

/** Load the KEK from env, else from <dataDir>/.kek, else generate and persist it. */
export function loadOrCreateKek(envKek: string, kekPath: string): { kek: Buffer; created: boolean } {
  if (envKek) {
    const buf = Buffer.from(envKek, 'base64')
    if (buf.length !== 32) throw new Error('JIRASHEETS_KEK must be 32 bytes, base64-encoded')
    return { kek: buf, created: false }
  }
  if (existsSync(kekPath)) {
    const buf = Buffer.from(readFileSync(kekPath, 'utf8').trim(), 'base64')
    if (buf.length !== 32) throw new Error(`${kekPath} is not a valid 32-byte base64 key`)
    return { kek: buf, created: false }
  }
  const kek = randomBytes(32)
  writeFileSync(kekPath, kek.toString('base64') + '\n', { mode: 0o600 })
  chmodSync(kekPath, 0o600)
  return { kek, created: true }
}

/* ---- admin passphrase (scrypt; no native dependency) -------------------- */

const SCRYPT = { N: 2 ** 15, r: 8, p: 1 } as const
/** 128 * N * r, with headroom. Node's default maxmem (32MB) is just under what N=2^15 needs. */
const SCRYPT_MAXMEM = 128 * SCRYPT.N * SCRYPT.r * 2

export function hashPassword(pw: string): string {
  const salt = randomBytes(16)
  const dk = scryptSync(pw, salt, 64, { ...SCRYPT, maxmem: SCRYPT_MAXMEM })
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${dk.toString('base64')}`
}

export function verifyPassword(pw: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, N, r, p, saltB64, dkB64] = parts
  const salt = Buffer.from(saltB64!, 'base64')
  const want = Buffer.from(dkB64!, 'base64')
  const got = scryptSync(pw, salt, want.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: 128 * Number(N) * Number(r) * 2,
  })
  return got.length === want.length && timingSafeEqual(got, want)
}
