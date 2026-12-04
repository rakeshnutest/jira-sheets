/**
 * Pure unit tests for the two security primitives:
 *   - crypto/envelope.ts — per-record DEK envelope encryption + scrypt passwords
 *   - log.ts             — the registered-value redactor (no token in any log line)
 *
 * Run: npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  seal, open, fingerprint, loadOrCreateKek, hashPassword, verifyPassword,
} from '../src/server/crypto/envelope.ts'
import { registerSecret, forgetSecret, redact } from '../src/server/log.ts'

/* ================= envelope encryption ================= */

const KEK = randomBytes(32)

test('seal/open round-trips the token', () => {
  const s = seal('super-secret-PAT-value-123', KEK)
  assert.equal(open(s, KEK), 'super-secret-PAT-value-123')
})

test('each seal uses a fresh DEK and nonce — same token, different ciphertext', () => {
  const a = seal('same-token-twice', KEK)
  const b = seal('same-token-twice', KEK)
  assert.notEqual(a.cipher.toString('hex'), b.cipher.toString('hex'))
  assert.notEqual(a.nonce.toString('hex'), b.nonce.toString('hex'))
  assert.notEqual(a.dekCipher.toString('hex'), b.dekCipher.toString('hex'))
  assert.equal(a.fingerprint, b.fingerprint, 'fingerprint is a stable identifier')
})

test('opening with the wrong KEK fails — never returns garbage', () => {
  const s = seal('token', KEK)
  assert.throws(() => open(s, randomBytes(32)))
})

test('a tampered ciphertext is rejected (GCM auth)', () => {
  const s = seal('integrity-matters', KEK)
  const bent = Buffer.from(s.cipher)
  bent[0] ^= 0xff
  assert.throws(() => open({ ...s, cipher: bent }, KEK))
})

test('fingerprints identify without revealing', () => {
  const fp = fingerprint('some-very-long-personal-access-token')
  assert.ok(fp.length <= 20, 'short display form')
  assert.ok(!fp.includes('personal'), 'no token material')
  assert.equal(fp, fingerprint('some-very-long-personal-access-token'), 'deterministic')
  assert.notEqual(fp, fingerprint('a-different-token'))
})

test('loadOrCreateKek: creates a 0600 key file once, then reloads the same key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chia-kek-'))
  try {
    const p = join(dir, '.kek')
    const first = loadOrCreateKek('', p)
    assert.equal(first.created, true)
    assert.equal(first.kek.length, 32)
    assert.equal(statSync(p).mode & 0o777, 0o600, 'key file is owner-only')
    const second = loadOrCreateKek('', p)
    assert.equal(second.created, false)
    assert.equal(second.kek.toString('hex'), first.kek.toString('hex'), 'stable across boots')
    // a sealed value survives a "restart"
    const s = seal('survives-reboots', first.kek)
    assert.equal(open(s, second.kek), 'survives-reboots')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('env-supplied KEK wins over the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chia-kek-env-'))
  try {
    const envKek = randomBytes(32).toString('base64')
    const { kek, created } = loadOrCreateKek(envKek, join(dir, '.kek'))
    assert.equal(kek.toString('base64'), envKek)
    assert.equal(created, false, 'no file created when env provides the key')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scrypt passwords: verify, reject, and salt uniqueness', () => {
  const h = hashPassword('panacea')
  assert.ok(verifyPassword('panacea', h))
  assert.ok(!verifyPassword('wrong', h))
  assert.ok(!h.includes('panacea'), 'hash does not embed the password')
  assert.notEqual(h, hashPassword('panacea'), 'fresh salt every time')
})

test('verifyPassword tolerates malformed stored values instead of throwing', () => {
  assert.equal(verifyPassword('x', 'not-a-real-hash'), false)
  assert.equal(verifyPassword('x', ''), false)
})

/* ================= log redactor ================= */

test('registered secrets are masked anywhere they appear; unregistered text is untouched', () => {
  registerSecret('ghp_SECRETSECRETSECRET')
  try {
    assert.equal(
      redact('calling with ghp_SECRETSECRETSECRET now'),
      'calling with «redacted» now',
    )
    assert.deepEqual(
      redact({ msg: 'x', nested: ['ghp_SECRETSECRETSECRET', 'keep-me'] }),
      { msg: 'x', nested: ['«redacted»', 'keep-me'] },
    )
    // shape heuristics must NOT fire: paths and issue keys stay readable
    assert.equal(redact('/Users/me/data/jirasheets.db PROJ-460'), '/Users/me/data/jirasheets.db PROJ-460')
  } finally {
    forgetSecret('ghp_SECRETSECRETSECRET')
  }
  assert.equal(redact('ghp_SECRETSECRETSECRET'), 'ghp_SECRETSECRETSECRET', 'forgotten = no longer masked')
})

test('short values never register — masking "ab" would shred every log line', () => {
  registerSecret('ab')
  assert.equal(redact('absolutely normal'), 'absolutely normal')
})

test('credential headers are masked even when unregistered', () => {
  assert.equal(redact('authorization: Bearer abcdefghijklmnop'), 'authorization: Bearer «redacted»')
  assert.equal(redact('Basic dXNlcjpwYXNzd29yZA=='), 'Basic «redacted»')
})

test('sensitive KEY NAMES are masked wholesale (password, token, cookie, kek…)', () => {
  const out = redact({
    password: 'hunter2', token: 'tkn', authorization: 'Bearer x', kek: 'k',
    summary: 'stays', Token_Cipher: undefined, dek_cipher: 'bin',
  })
  assert.equal(out.password, '«redacted»')
  assert.equal(out.token, '«redacted»')
  assert.equal(out.authorization, '«redacted»')
  assert.equal(out.kek, '«redacted»')
  assert.equal(out.dek_cipher, '«redacted»')
  assert.equal(out.summary, 'stays')
})

test('Error objects are flattened and scrubbed', () => {
  registerSecret('secret-in-error-message')
  try {
    const r = redact(new Error('failed with secret-in-error-message attached'))
    assert.ok(!String(r).includes('secret-in-error-message'))
    assert.match(String(r), /«redacted»/)
  } finally {
    forgetSecret('secret-in-error-message')
  }
})

test('redact leaves primitives and null alone', () => {
  assert.equal(redact(42), 42)
  assert.equal(redact(null), null)
  assert.equal(redact(true), true)
})
