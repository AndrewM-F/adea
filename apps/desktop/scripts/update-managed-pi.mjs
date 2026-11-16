import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageManagedPi } from './managed-pi-artifact.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const supportedTargets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'windows-x64']

/** Keep the offline qualification allowlist aligned with the exact pinned releases. */
export function managedPiOfflineReads(config, pin) {
  if (
    !Array.isArray(config.offlineExpectedReads) ||
    !config.offlineExpectedReads.every((url) => typeof url === 'string')
  )
    throw new Error('Invalid offline expected reads')
  const asset =
    /^https:\/\/github\.com\/earendil-works\/pi\/releases\/download\/v\d+\.\d+\.\d+\/pi-(?:(?:darwin|linux)-(?:arm64|x64)\.tar\.gz|windows-x64\.zip)$/
  const other = config.offlineExpectedReads.filter((url) => !asset.test(url))
  return {
    ...config,
    offlineExpectedReads: [...other, ...supportedTargets.map((target) => pin.targets[target].url)],
  }
}

async function download(url, limit, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(120000) })
  if (!response.ok) throw new Error(`Pi release HTTP ${response.status}`)
  if (!response.body) throw new Error('Pi release body missing')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new Error('Pi release exceeds download limit')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

// Updating checksums inspects foreign-platform payloads but never executes them.
// Runtime/version and ACP qualification remain required before accepting the update MR.
export async function managedPiChecksums(pin, fetchImpl = fetch) {
  if (!/^\d+\.\d+\.\d+$/.test(pin.version ?? '')) throw new Error('Invalid Pi version')
  if (
    JSON.stringify(Object.keys(pin.targets).toSorted()) !==
    JSON.stringify(supportedTargets.toSorted())
  )
    throw new Error('Managed Pi target set must preserve all supported platforms')
  const base = `https://github.com/earendil-works/pi/releases/download/v${pin.version}`
  const sums = (await download(`${base}/SHA256SUMS`, 65536, fetchImpl)).toString('utf8')
  const checksums = new Map()
  for (const line of sums.trim().split('\n')) {
    const match = /^([a-f0-9]{64})\s+\*?([^\s/]+)$/.exec(line.trim())
    if (!match || checksums.has(match[2]))
      throw new Error('Invalid or duplicate Pi checksum record')
    checksums.set(match[2], match[1])
  }
  const root = await mkdtemp(join(tmpdir(), 'managed-pi-update-'))
  try {
    const targets = {}
    for (const target of supportedTargets) {
      const windows = target.startsWith('windows-')
      const filename = `pi-${target}.${windows ? 'zip' : 'tar.gz'}`
      const expected = checksums.get(filename)
      if (!expected) throw new Error(`Pi checksum missing for ${target}`)
      const url = `${base}/${filename}`
      const bytes = await download(url, 128 * 1024 * 1024, fetchImpl)
      if (hash(bytes) !== expected) throw new Error(`Pi checksum mismatch for ${target}`)
      const archive = join(root, filename)
      const destination = join(root, target)
      await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 })
      await stageManagedPi({
        archive,
        sha256: expected,
        version: pin.version,
        destination,
        format: windows ? 'zip' : 'tar.gz',
        probeVersion: async () => pin.version,
      })
      targets[target] = {
        url,
        sha256: expected,
        executableSha256: hash(await readFile(join(destination, windows ? 'pi.exe' : 'pi'))),
        manifestSha256: hash(await readFile(join(destination, 'payload-manifest.json'))),
      }
    }
    return { ...pin, targets }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
