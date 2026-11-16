import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

export async function stageManagedPiBundle({
  shellRoot,
  target = `${process.platform}-${process.arch}`,
  fetchImpl = fetch,
}) {
  const pin = JSON.parse(
    await readFile(join(shellRoot, 'src/dev-runtime/harness/managed-pi-pin.json'), 'utf8')
  )
  const normalized = target.replace(/^macos-/, 'darwin-').replace(/^win32-/, 'windows-')
  const directory = join(shellRoot, 'build/managed-pi')
  // Managed Pi is not qualified on Windows. Never carry a stale archive into its payload.
  if (normalized.startsWith('windows-')) {
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })
    return null
  }
  const artifact = pin.targets[normalized]
  if (!artifact) {
    throw new Error(`Adea's managed Pi installer does not support ${normalized}`)
  }
  const extension = normalized.startsWith('windows-') ? 'zip' : 'tar.gz'
  const output = join(directory, `managed-pi-${pin.version}-${normalized}.${extension}`)
  try {
    if (digest(await readFile(output)) === artifact.sha256) return output
  } catch {}
  const response = await fetchImpl(artifact.url, { signal: AbortSignal.timeout(120000) })
  if (!response.ok || !response.body)
    throw new Error(`Managed Pi download failed: ${response.status}`)
  const chunks = []
  let total = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.length
      if (total > 128 * 1024 * 1024) throw new Error('Managed Pi archive exceeds limit')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  const bytes = Buffer.concat(chunks)
  if (digest(bytes) !== artifact.sha256) throw new Error('Managed Pi archive digest mismatch')
  await mkdir(directory, { recursive: true })
  const temporary = `${output}.${process.pid}.tmp`
  await writeFile(temporary, bytes, { mode: 0o600 })
  await rename(temporary, output)
  return output
}
