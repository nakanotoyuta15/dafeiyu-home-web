import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { argon2idAsync } from '@noble/hashes/argon2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { gunzipSync, gzipSync } from 'fflate'
import type { Argon2KdfParams, VaultKeyDocument } from './types.js'

/** 协议命名空间与信封头常量（兼容 ELW1 二进制信封规范） */
export const PROTOCOL_NS = 'elsewhere'
export const VAULT_KEY_AAD_PREFIX = `${PROTOCOL_NS}:vault-key:v1:`
export const OBJECT_AAD_PREFIX = `${PROTOCOL_NS}:obj:v1:`

export const ENVELOPE_MAGIC = new Uint8Array([0x45, 0x4c, 0x57, 0x31]) // "ELW1"
export const ENVELOPE_SUITE = 0x01
export const ENVELOPE_FLAG_RAW = 0x00
export const ENVELOPE_FLAG_GZIP = 0x01
export const ENVELOPE_HEADER_LEN = 32
export const POLY1305_TAG_LEN = 16
export const COMPRESSION_THRESHOLD_BYTES = 512

export const DEFAULT_KDF_PARAMS: Argon2KdfParams = {
  m: 65536,
  t: 3,
  p: 1,
  dkLen: 32,
}

const textDecoder = new TextDecoder('utf-8', { fatal: true })

export class SyncCryptoError extends Error {
  readonly code: 'INVALID_PASSPHRASE' | 'INVALID_ENVELOPE' | 'DECRYPT_FAILED' | 'INVALID_KDF'

  constructor(
    code: 'INVALID_PASSPHRASE' | 'INVALID_ENVELOPE' | 'DECRYPT_FAILED' | 'INVALID_KDF',
    message: string
  ) {
    super(message)
    this.name = 'SyncCryptoError'
    this.code = code
  }
}

export const utf8Bytes = (text: string): Uint8Array => utf8ToBytes(text)

export const decodeUtf8 = (bytes: Uint8Array): string => textDecoder.decode(bytes)

export const sha256Hex = (data: Uint8Array | string): string =>
  bytesToHex(sha256(typeof data === 'string' ? utf8ToBytes(data) : data))

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const bytesToBase64 = (bytes: Uint8Array): string => {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  const len = bytes.length
  const parts: string[] = []
  let i = 0
  for (; i + 2 < len; i += 3) {
    const triplet = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    parts.push(
      BASE64_ALPHABET[(triplet >> 18) & 63] +
        BASE64_ALPHABET[(triplet >> 12) & 63] +
        BASE64_ALPHABET[(triplet >> 6) & 63] +
        BASE64_ALPHABET[triplet & 63]
    )
  }
  if (i < len) {
    const hasSecond = i + 1 < len
    const triplet = (bytes[i] << 16) | (hasSecond ? bytes[i + 1] << 8 : 0)
    parts.push(
      BASE64_ALPHABET[(triplet >> 18) & 63] +
        BASE64_ALPHABET[(triplet >> 12) & 63] +
        (hasSecond ? BASE64_ALPHABET[(triplet >> 6) & 63] : '=') +
        '='
    )
  }
  return parts.join('')
}

export const base64ToBytes = (base64: string): Uint8Array => {
  const cleaned = base64.replace(/\s+/g, '')
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(cleaned, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(cleaned)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export const randomUuidV4 = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytesToHex(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const isSecretsObjectPath = (canonicalObjectPath: string): boolean => {
  const normalized = canonicalObjectPath.replace(/^\/+/, '')
  return normalized === 'secrets.enc' || normalized.endsWith('/secrets.enc')
}

const validateKdfParams = (params: Argon2KdfParams): void => {
  if (
    !Number.isInteger(params.m) ||
    params.m < 8 ||
    params.m > 524288 ||
    !Number.isInteger(params.t) ||
    params.t < 1 ||
    params.t > 32 ||
    !Number.isInteger(params.p) ||
    params.p < 1 ||
    params.p > 8 ||
    params.dkLen !== 32
  ) {
    throw new SyncCryptoError('INVALID_KDF', 'Invalid Argon2id parameters')
  }
}

const deriveKek = async (
  passphrase: string,
  salt: Uint8Array,
  params: Argon2KdfParams
): Promise<Uint8Array> => {
  validateKdfParams(params)
  const normalized = passphrase.normalize('NFC')
  return argon2idAsync(utf8ToBytes(normalized), salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: params.dkLen,
    asyncTick: 16,
  })
}

const wrapDekWithKek = (dek: Uint8Array, kek: Uint8Array, vaultId: string) => {
  const nonce = randomBytes(24)
  const aad = utf8ToBytes(`${VAULT_KEY_AAD_PREFIX}${vaultId}`)
  const wrappedDek = xchacha20poly1305(kek, nonce, aad).encrypt(dek)
  return { nonce, wrappedDek }
}

export const createVaultKey = async (
  passphrase: string,
  options?: { kdfParams?: Argon2KdfParams; vaultId?: string }
): Promise<{ document: VaultKeyDocument; dek: Uint8Array }> => {
  const kdfParams = options?.kdfParams ?? DEFAULT_KDF_PARAMS
  const vaultId = options?.vaultId ?? randomUuidV4()
  const salt = randomBytes(16)
  const dek = randomBytes(32)
  const kek = await deriveKek(passphrase, salt, kdfParams)
  try {
    const { nonce, wrappedDek } = wrapDekWithKek(dek, kek, vaultId)
    const document: VaultKeyDocument = {
      version: 1,
      vaultId,
      kdf: 'argon2id',
      kdfParams: { ...kdfParams },
      saltBase64: bytesToBase64(salt),
      cipher: 'xchacha20poly1305',
      nonceBase64: bytesToBase64(nonce),
      wrappedDekBase64: bytesToBase64(wrappedDek),
    }
    return { document, dek }
  } finally {
    kek.fill(0)
  }
}

export const unlockVaultKey = async (
  document: VaultKeyDocument,
  passphrase: string
): Promise<Uint8Array> => {
  if (
    document.version !== 1 ||
    document.kdf !== 'argon2id' ||
    document.cipher !== 'xchacha20poly1305' ||
    !document.vaultId
  ) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Unsupported vault key document')
  }
  const salt = base64ToBytes(document.saltBase64)
  const nonce = base64ToBytes(document.nonceBase64)
  const wrappedDek = base64ToBytes(document.wrappedDekBase64)
  if (salt.byteLength !== 16 || nonce.byteLength !== 24 || wrappedDek.byteLength < 32 + 16) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Malformed vault key document')
  }
  const kek = await deriveKek(passphrase, salt, document.kdfParams)
  try {
    const aad = utf8ToBytes(`${VAULT_KEY_AAD_PREFIX}${document.vaultId}`)
    const dek = xchacha20poly1305(kek, nonce, aad).decrypt(wrappedDek)
    if (dek.byteLength !== 32) {
      throw new SyncCryptoError('INVALID_ENVELOPE', 'Decrypted DEK length mismatch')
    }
    return dek
  } catch (error) {
    if (error instanceof SyncCryptoError) {
      throw error
    }
    throw new SyncCryptoError('INVALID_PASSPHRASE', '同步口令错误或密钥文档已损坏')
  } finally {
    kek.fill(0)
  }
}

export const rewrapVaultKey = async (
  document: VaultKeyDocument,
  oldPassphrase: string,
  newPassphrase: string,
  options?: { kdfParams?: Argon2KdfParams }
): Promise<{ document: VaultKeyDocument; dek: Uint8Array }> => {
  const dek = await unlockVaultKey(document, oldPassphrase)
  const kdfParams = options?.kdfParams ?? document.kdfParams ?? DEFAULT_KDF_PARAMS
  const salt = randomBytes(16)
  const newKek = await deriveKek(newPassphrase, salt, kdfParams)
  try {
    const { nonce, wrappedDek } = wrapDekWithKek(dek, newKek, document.vaultId)
    const nextDocument: VaultKeyDocument = {
      version: 1,
      vaultId: document.vaultId,
      kdf: 'argon2id',
      kdfParams: { ...kdfParams },
      saltBase64: bytesToBase64(salt),
      cipher: 'xchacha20poly1305',
      nonceBase64: bytesToBase64(nonce),
      wrappedDekBase64: bytesToBase64(wrappedDek),
    }
    return { document: nextDocument, dek }
  } finally {
    newKek.fill(0)
  }
}

const deriveObjectSubkey = (
  dek: Uint8Array,
  nonce: Uint8Array,
  canonicalObjectPath: string
): Uint8Array => hkdf(sha512, dek, nonce, utf8ToBytes(`${OBJECT_AAD_PREFIX}${canonicalObjectPath}`), 32)

const buildObjectAad = (header32: Uint8Array, canonicalObjectPath: string): Uint8Array =>
  concatBytes(header32, utf8ToBytes('|'), utf8ToBytes(canonicalObjectPath))

export const encryptObject = (
  dek: Uint8Array,
  canonicalObjectPath: string,
  plaintext: Uint8Array,
  options?: { compress?: boolean }
): Uint8Array => {
  if (dek.byteLength !== 32) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'DEK must be 32 bytes')
  }
  const secretsPath = isSecretsObjectPath(canonicalObjectPath)
  // secrets.enc 无论大小与调用参数，一律禁止压缩（防压缩侧信道）
  const shouldCompress =
    !secretsPath && options?.compress === true && plaintext.byteLength > COMPRESSION_THRESHOLD_BYTES
  const payload = shouldCompress ? gzipSync(plaintext) : plaintext
  const flags = shouldCompress ? ENVELOPE_FLAG_GZIP : ENVELOPE_FLAG_RAW
  const nonce = randomBytes(24)
  const header = new Uint8Array(ENVELOPE_HEADER_LEN)
  header.set(ENVELOPE_MAGIC, 0)
  header[4] = ENVELOPE_SUITE
  header[5] = flags
  header[6] = 0x00
  header[7] = 0x00
  header.set(nonce, 8)

  const subkey = deriveObjectSubkey(dek, nonce, canonicalObjectPath)
  try {
    const aad = buildObjectAad(header, canonicalObjectPath)
    const ciphertext = xchacha20poly1305(subkey, nonce, aad).encrypt(payload)
    return concatBytes(header, ciphertext)
  } finally {
    subkey.fill(0)
  }
}

export const decryptObject = (
  dek: Uint8Array,
  canonicalObjectPath: string,
  envelope: Uint8Array
): Uint8Array => {
  if (dek.byteLength !== 32) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'DEK must be 32 bytes')
  }
  if (envelope.byteLength < ENVELOPE_HEADER_LEN + POLY1305_TAG_LEN) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Encrypted envelope is truncated')
  }
  for (let i = 0; i < 4; i += 1) {
    if (envelope[i] !== ENVELOPE_MAGIC[i]) {
      throw new SyncCryptoError('INVALID_ENVELOPE', 'Invalid envelope magic header')
    }
  }
  const suite = envelope[4]
  const flags = envelope[5]
  const reserved0 = envelope[6]
  const reserved1 = envelope[7]
  if (suite !== ENVELOPE_SUITE || reserved0 !== 0 || reserved1 !== 0) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Unsupported envelope header')
  }
  if (flags !== ENVELOPE_FLAG_RAW && flags !== ENVELOPE_FLAG_GZIP) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Invalid envelope compression flags')
  }
  if (isSecretsObjectPath(canonicalObjectPath) && flags !== ENVELOPE_FLAG_RAW) {
    throw new SyncCryptoError('INVALID_ENVELOPE', 'Secrets object must not be compressed')
  }

  const header = envelope.subarray(0, ENVELOPE_HEADER_LEN)
  const nonce = envelope.subarray(8, ENVELOPE_HEADER_LEN)
  const ciphertext = envelope.subarray(ENVELOPE_HEADER_LEN)
  const subkey = deriveObjectSubkey(dek, nonce, canonicalObjectPath)
  try {
    const aad = buildObjectAad(header, canonicalObjectPath)
    const decrypted = xchacha20poly1305(subkey, nonce, aad).decrypt(ciphertext)
    return flags === ENVELOPE_FLAG_GZIP ? gunzipSync(decrypted) : decrypted
  } catch (error) {
    if (error instanceof SyncCryptoError) {
      throw error
    }
    throw new SyncCryptoError('DECRYPT_FAILED', '云端数据校验失败或已被篡改')
  } finally {
    subkey.fill(0)
  }
}

export type PassphraseStrength = {
  level: 0 | 1 | 2 | 3
  label: 'empty' | 'weak' | 'medium' | 'strong'
}

/** 评估口令强度（用于三格强度条：空 / 弱红 / 中黄 / 强绿） */
export const evaluatePassphraseStrength = (passphrase: string): PassphraseStrength => {
  if (!passphrase) {
    return { level: 0, label: 'empty' }
  }
  let score = 0
  if (passphrase.length >= 8) {
    score += 1
  }
  if (passphrase.length >= 12) {
    score += 1
  }
  const classes = [
    /[a-z]/.test(passphrase),
    /[A-Z]/.test(passphrase),
    /\d/.test(passphrase),
    /[^a-zA-Z0-9]/.test(passphrase),
  ].filter(Boolean).length
  if (classes >= 2) {
    score += 1
  }
  if (classes >= 3 && passphrase.length >= 10) {
    score += 1
  }
  if (passphrase.length < 8 || score <= 1) {
    return { level: 1, label: 'weak' }
  }
  if (score <= 2) {
    return { level: 2, label: 'medium' }
  }
  return { level: 3, label: 'strong' }
}
