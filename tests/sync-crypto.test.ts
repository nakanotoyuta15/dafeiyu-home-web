import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ENVELOPE_FLAG_GZIP,
  ENVELOPE_FLAG_RAW,
  ENVELOPE_HEADER_LEN,
  createVaultKey,
  decryptObject,
  decodeUtf8,
  encryptObject,
  evaluatePassphraseStrength,
  rewrapVaultKey,
  unlockVaultKey,
  utf8Bytes,
} from '../src/services/sync/crypto.js'

const TEST_KDF = { m: 1024, t: 1, p: 1, dkLen: 32 }

describe('sync-crypto', () => {
  it('derives and unwraps VaultKeyDocument with NFC normalization and rewraps without changing DEK', async () => {
    const nfdPass = 'cafe\u0301-测试口令-123'
    const nfcPass = nfdPass.normalize('NFC')
    assert.notEqual(nfdPass, nfcPass)

    const { document, dek } = await createVaultKey(nfdPass, { kdfParams: TEST_KDF })
    assert.equal(dek.byteLength, 32)
    assert.equal(document.version, 1)
    assert.equal(document.kdf, 'argon2id')

    const unlocked = await unlockVaultKey(document, nfcPass)
    assert.deepEqual(unlocked, dek)

    await assert.rejects(() => unlockVaultKey(document, 'wrong-passphrase'), /口令错误|损坏/)

    const path = 'objects/11111111-1111-4111-8111-111111111111/sessions/s1.enc'
    const cipher = encryptObject(dek, path, utf8Bytes('hello encrypted world'))

    const rewrapped = await rewrapVaultKey(document, nfcPass, 'NewStrongPass#2026', {
      kdfParams: TEST_KDF,
    })
    assert.equal(rewrapped.document.vaultId, document.vaultId)
    assert.deepEqual(rewrapped.dek, dek)
    assert.notEqual(rewrapped.document.saltBase64, document.saltBase64)

    await assert.rejects(() => unlockVaultKey(rewrapped.document, nfcPass))
    const unlockedAfterRewrap = await unlockVaultKey(rewrapped.document, 'NewStrongPass#2026')
    assert.deepEqual(unlockedAfterRewrap, dek)
    assert.equal(decodeUtf8(decryptObject(unlockedAfterRewrap, path, cipher)), 'hello encrypted world')
  })

  it('compresses JSON payloads > 512B when requested, but never compresses secrets.enc', async () => {
    const { dek } = await createVaultKey('StrongPass#1234', { kdfParams: TEST_KDF })
    const largeJson = JSON.stringify({
      messages: Array.from({ length: 40 }, (_, i) => ({
        id: `m-${i}`,
        text: 'repeated text for gzip compression test '.repeat(3),
      })),
    })
    const largeBytes = utf8Bytes(largeJson)
    assert.ok(largeBytes.byteLength > 512)

    const sessionPath = 'objects/11111111-1111-4111-8111-111111111111/sessions/s1.enc'
    const compressedEnv = encryptObject(dek, sessionPath, largeBytes, { compress: true })
    assert.equal(compressedEnv[5], ENVELOPE_FLAG_GZIP)
    assert.ok(compressedEnv.byteLength < largeBytes.byteLength)
    assert.equal(decodeUtf8(decryptObject(dek, sessionPath, compressedEnv)), largeJson)

    const smallBytes = utf8Bytes('{"ok":true}')
    const smallEnv = encryptObject(dek, sessionPath, smallBytes, { compress: true })
    assert.equal(smallEnv[5], ENVELOPE_FLAG_RAW)
    assert.equal(decodeUtf8(decryptObject(dek, sessionPath, smallEnv)), '{"ok":true}')

    const secretsPath = 'objects/11111111-1111-4111-8111-111111111111/secrets.enc'
    const secretsEnv = encryptObject(dek, secretsPath, largeBytes, { compress: true })
    assert.equal(secretsEnv[5], ENVELOPE_FLAG_RAW)
    assert.equal(decodeUtf8(decryptObject(dek, secretsPath, secretsEnv)), largeJson)
  })

  it('rejects tampered header bytes, tampered ciphertext, and cross-path object swaps', async () => {
    const { dek } = await createVaultKey('StrongPass#1234', { kdfParams: TEST_KDF })
    const pathA = 'objects/11111111-1111-4111-8111-111111111111/sessions/a.enc'
    const pathB = 'objects/11111111-1111-4111-8111-111111111111/sessions/b.enc'
    const env = encryptObject(dek, pathA, utf8Bytes('secret payload A'))

    // 篡改 Header 中 Nonce 字节
    const badHeader = new Uint8Array(env)
    badHeader[10] ^= 0xff
    assert.throws(() => decryptObject(dek, pathA, badHeader))

    // 篡改 Reserved 字节
    const badReserved = new Uint8Array(env)
    badReserved[6] = 0x01
    assert.throws(() => decryptObject(dek, pathA, badReserved))

    // 篡改密文字节
    const badCipher = new Uint8Array(env)
    badCipher[ENVELOPE_HEADER_LEN + 1] ^= 0x01
    assert.throws(() => decryptObject(dek, pathA, badCipher))

    // 跨路径重放攻击（Path-Swap）
    assert.throws(() => decryptObject(dek, pathB, env))
  })

  it('evaluates passphrase strength levels', () => {
    assert.equal(evaluatePassphraseStrength('').level, 0)
    assert.equal(evaluatePassphraseStrength('12345').level, 1)
    assert.equal(evaluatePassphraseStrength('abcdefgh').level, 1)
    assert.equal(evaluatePassphraseStrength('abcd1234').level, 2)
    assert.equal(evaluatePassphraseStrength('Abcd1234!@#').level, 3)
  })
})
