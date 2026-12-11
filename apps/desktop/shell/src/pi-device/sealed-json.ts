// A small JSON file sealed with AES-256-GCM under a key from the device seed (identity.ts), which
// lives in the OS credential store: a copied data directory opens nothing on its own. Each write
// takes a fresh random 96-bit IV; the tag authenticates the whole file.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const FILE_VERSION = 1
const GCM_IV_BYTES = 12
const GCM_TAG_BYTES = 16

/** The sealed file's text for `value`. */
export function sealJson(key: Buffer, value: unknown): string {
  const iv = randomBytes(GCM_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES })
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return JSON.stringify({
    v: FILE_VERSION,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  })
}

/** The value a sealed file holds. Throws `SEALED_FILE_UNREADABLE` for anything else. */
export function openJson(key: Buffer, text: string): unknown {
  try {
    const file = JSON.parse(text) as { v?: unknown; iv?: unknown; tag?: unknown; data?: unknown }
    if (
      file.v !== FILE_VERSION ||
      typeof file.iv !== 'string' ||
      typeof file.tag !== 'string' ||
      typeof file.data !== 'string'
    )
      throw new Error('shape')
    const iv = Buffer.from(file.iv, 'base64')
    const tag = Buffer.from(file.tag, 'base64')
    if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) throw new Error('shape')
    if (iv.toString('base64') !== file.iv || tag.toString('base64') !== file.tag)
      throw new Error('shape')
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES })
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([
      decipher.update(Buffer.from(file.data, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8'))
  } catch {
    throw new Error('SEALED_FILE_UNREADABLE')
  }
}
