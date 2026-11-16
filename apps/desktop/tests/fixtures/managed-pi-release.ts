// Installer acceptance uses the actual pinned release, shared across this test process. A caller
// may provide an already downloaded archive; otherwise the exact pinned URL is fetched once.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pin from '../../shell/src/dev-runtime/harness/managed-pi-pin.json'

const MAX_BYTES = 128 * 1024 * 1024
const key =
  `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}` as keyof typeof pin.targets
const target = pin.targets[key]
let loading: Promise<Uint8Array> | undefined

export function pinnedManagedPiArchive(): Promise<Uint8Array> {
  return (loading ??= load())
}

async function load(): Promise<Uint8Array> {
  if (!target) throw new Error(`No managed Pi release fixture for ${key}`)
  const supplied = process.env.ADEA_MANAGED_PI_TEST_ARCHIVE
  const staged = join(
    import.meta.dir,
    '../../shell/build/managed-pi',
    `managed-pi-${pin.version}-${key}.${key.startsWith('windows-') ? 'zip' : 'tar.gz'}`
  )
  let bytes: Uint8Array | undefined
  for (const path of [supplied, staged]) {
    if (!path) continue
    try {
      const candidate = await readFile(path)
      if (candidate.byteLength <= MAX_BYTES && digest(candidate) === target.sha256) {
        bytes = candidate
        break
      }
      if (path === supplied)
        throw new Error('Supplied managed Pi test archive does not match the pin')
    } catch (error) {
      if (path === supplied) throw error
    }
  }
  if (!bytes) {
    const response = await fetch(target.url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok || !response.body)
      throw new Error(`Managed Pi fixture download failed: ${response.status}`)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > MAX_BYTES) throw new Error('Managed Pi fixture exceeds the size limit')
        chunks.push(part.value)
      }
    } finally {
      await reader.cancel()
    }
    bytes = Buffer.concat(chunks)
  }
  if (digest(bytes) !== target.sha256) throw new Error('Managed Pi fixture digest mismatch')
  return bytes
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
