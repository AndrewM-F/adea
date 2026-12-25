import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { promisify } from 'node:util'

const MAGIC = 'adea-local-home'
const VERSION = 1
const MAX_TEXT_BYTES = 4 * 1024 * 1024
const HOME_BACKUP_MAX_BYTES = 6 * 1024 * 1024
export const HOME_BACKUP_MAX_ROWS = 10_000
/** One text may fill the file: its whole size is what is bounded. */
export const HOME_BACKUP_TEXT_LIMIT = MAX_TEXT_BYTES
const deriveKey = promisify(scrypt)
const B64 = /^[A-Za-z0-9_-]+$/

export class HomeBackupError extends Error {
  constructor(
    readonly code: 'invalid' | 'version' | 'passphrase' | 'too_large' | 'not_empty' | 'unavailable'
  ) {
    super(code)
  }
}

export function invalid(): never {
  throw new HomeBackupError('invalid')
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

export function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit) return invalid()
  return value
}

export function rows<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) return invalid()
  if (value.length > HOME_BACKUP_MAX_ROWS) throw new HomeBackupError('too_large')
  return value.map(parse)
}

export function oneOf<const T extends string>(value: unknown, permitted: readonly T[]): T {
  if (typeof value !== 'string' || !permitted.some((item) => item === value)) return invalid()
  return value as T
}

function password(value: unknown): string {
  if (typeof value !== 'string' || value.length < 12 || Buffer.byteLength(value) > 256)
    throw new HomeBackupError('passphrase')
  return value
}

function bytes(value: unknown, size?: number): Buffer {
  if (typeof value !== 'string' || !B64.test(value)) return invalid()
  const result = Buffer.from(value, 'base64url')
  if ((size !== undefined && result.length !== size) || result.toString('base64url') !== value)
    return invalid()
  return result
}

export async function encryptHomeBackup(payload: unknown, passphrase: unknown): Promise<string> {
  const secret = password(passphrase)
  const clear = JSON.stringify(payload)
  if (Buffer.byteLength(clear) > MAX_TEXT_BYTES) throw new HomeBackupError('too_large')
  const salt = randomBytes(16)
  const nonce = randomBytes(12)
  const key = (await deriveKey(secret, salt, 32)) as Buffer
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(`${MAGIC}/${VERSION}`))
    const data = Buffer.concat([cipher.update(clear, 'utf8'), cipher.final()])
    return JSON.stringify({
      format: MAGIC,
      version: VERSION,
      salt: salt.toString('base64url'),
      nonce: nonce.toString('base64url'),
      data: data.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    })
  } finally {
    key.fill(0)
  }
}

export async function decryptHomeBackup(file: unknown, passphrase: unknown): Promise<unknown> {
  const secret = password(passphrase)
  if (typeof file !== 'string') return invalid()
  if (Buffer.byteLength(file) > HOME_BACKUP_MAX_BYTES) throw new HomeBackupError('too_large')
  let payload: Record<string, unknown>
  try {
    payload = object(JSON.parse(file))
  } catch {
    return invalid()
  }
  if (payload.format !== MAGIC || !Number.isSafeInteger(payload.version)) return invalid()
  if (payload.version !== VERSION) throw new HomeBackupError('version')
  if (Object.keys(payload).length !== 6) return invalid()
  const salt = bytes(payload.salt, 16)
  const nonce = bytes(payload.nonce, 12)
  const data = bytes(payload.data)
  const tag = bytes(payload.tag, 16)
  if (data.length > MAX_TEXT_BYTES) throw new HomeBackupError('too_large')
  const key = (await deriveKey(secret, salt, 32)) as Buffer
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(`${MAGIC}/${VERSION}`))
    cipher.setAuthTag(tag)
    const decoded = Buffer.concat([cipher.update(data), cipher.final()])
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) as unknown
  } catch {
    return invalid()
  } finally {
    key.fill(0)
  }
}
