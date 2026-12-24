// The same byte inventory defines the official vendor payload at staging and at
// packaged launch. No file type, path or permission is silently ignored.
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export type RoamInventoryEntry =
  | { path: string; type: 'directory'; mode: number }
  | { path: string; type: 'file'; size: number; sha256: string; mode: number }

const maxEntries = 50_000
const maxRuntimeBytes = 2 * 1024 * 1024 * 1024

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function hashFile(path: string, size: number): Promise<string> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length
    requireValue(bytes <= size, 'Roam payload file changed while reading')
    hash.update(chunk)
  }
  requireValue(bytes === size, 'Roam payload file changed while reading')
  return hash.digest('hex')
}

export async function roamPayloadInventory(
  root: string,
  ownerUid?: number
): Promise<RoamInventoryEntry[]> {
  const entries: RoamInventoryEntry[] = []
  let total = 0
  async function visit(prefix: string) {
    for (const name of readdirSync(join(root, prefix))) {
      requireValue(
        !name.includes('\\') &&
          [...name].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
        'invalid Roam payload filename'
      )
      const path = prefix ? `${prefix}/${name}` : name
      const full = join(root, path)
      const stat = lstatSync(full)
      requireValue(entries.length < maxEntries, 'Roam payload inventory entry limit exceeded')
      requireValue(
        (stat.mode & 0o7022) === 0 && (ownerUid === undefined || stat.uid === ownerUid),
        'unsafe Roam payload permissions or owner'
      )
      const mode = stat.mode & 0o777
      if (stat.isDirectory()) {
        entries.push({ path, type: 'directory', mode })
        await visit(path)
      } else {
        requireValue(
          stat.isFile() && stat.nlink === 1,
          'Roam payload must contain only directories and regular unlinked files'
        )
        total += stat.size
        requireValue(
          Number.isSafeInteger(total) && total <= maxRuntimeBytes,
          'Roam payload byte limit exceeded'
        )
        entries.push({
          path,
          type: 'file',
          size: stat.size,
          sha256: await hashFile(full, stat.size),
          mode,
        })
      }
    }
  }
  await visit('')
  return entries.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function roamInventoryBytes(entries: readonly RoamInventoryEntry[]): Buffer {
  return Buffer.from(JSON.stringify(entries, null, 2) + '\n')
}
