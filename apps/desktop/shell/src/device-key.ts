// The transitional device key: one random 256-bit AES key under the app data
// directory's `desktop-state/device.key` (owner-only). The command surface's
// sealed state and the local content store both encrypt under it; see
// docs/specs/local-content.md ("Current implementation and target limits")
// for the documented gap against the OS keyring target.
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'

const DEVICE_KEY_BYTES = 32

/** The key each file held when it was last read, and the file identity it was read from. */
const loaded = new Map<string, Readonly<{ identity: string; key: Buffer }>>()

/**
 * Reads the device key, minting it on first use. The key is created complete (written to a
 * temporary file, flushed, then linked into place, which never replaces a key another process
 * minted first), refused unless it is exactly 32 bytes, and kept in memory per path for as long as
 * the file on disk is the same one, so each seal and open costs one stat instead of a read.
 */
export function loadDeviceKey(keyFile: string): Buffer {
  let identity = fileIdentity(keyFile)
  if (identity === undefined) {
    mintDeviceKey(keyFile)
    identity = fileIdentity(keyFile)
  }
  const cached = loaded.get(keyFile)
  if (cached && cached.identity === identity) return Buffer.from(cached.key)
  const key = readFileSync(keyFile)
  if (key.byteLength !== DEVICE_KEY_BYTES) throw new Error('DEVICE_KEY_INVALID')
  if (identity !== undefined) loaded.set(keyFile, { identity, key: Buffer.from(key) })
  return key
}

function fileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function mintDeviceKey(keyFile: string): void {
  const temporary = `${keyFile}.${randomBytes(6).toString('hex')}.tmp`
  writeFlushed(temporary, randomBytes(DEVICE_KEY_BYTES))
  try {
    linkSync(temporary, keyFile)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Another process minted it first: keep theirs.
    if (code === 'EEXIST') return
    // A filesystem without hard links: create the file exclusively instead.
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw error
    try {
      writeFlushed(keyFile, readFileSync(temporary))
    } catch (fallback) {
      if ((fallback as NodeJS.ErrnoException).code !== 'EEXIST') throw fallback
    }
  } finally {
    rmSync(temporary, { force: true })
  }
}

function writeFlushed(path: string, bytes: Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeSync(fd, bytes)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    rmSync(path, { force: true })
    throw error
  }
  closeSync(fd)
}
