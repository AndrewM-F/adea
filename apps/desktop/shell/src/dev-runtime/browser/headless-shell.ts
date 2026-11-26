// The browser a lane runs when the machine has no Chromium of its own: Chrome for Testing's
// `chrome-headless-shell`, pinned by version and SHA-256 per platform in headless-shell-pin.json,
// downloaded on first use into `<data dir>/dev-runtime/browser/headless-shell/`. The pinned version,
// sizes and digests come from Chrome for Testing's last-known-good-versions-with-downloads.json
// (googlechromelabs.github.io/chrome-for-testing), each archive downloaded and hashed when pinned.
//
// The archive streams to a `.part` file within the pinned byte count (a retry resumes it with an
// HTTP range), is verified against the pinned digest before anything is unpacked, unpacks into a
// staging folder and is renamed into place in one step, so a lane never starts a half-written
// browser. The install record keeps the executable's digest; every later use checks it again.
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw } from 'node:zlib'

import pin from './headless-shell-pin.json' with { type: 'json' }

export type HeadlessShellPin = Readonly<{
  version: string
  host: string
  url: string
  platforms: Readonly<Record<string, Readonly<{ sha256: string; bytes: number }>>>
}>

export const HEADLESS_SHELL_PIN: HeadlessShellPin = pin

/** Chrome for Testing's platform name for this host, or undefined where it publishes none. */
export function cftPlatform(platform: NodeJS.Platform, arch: string): string | undefined {
  if (platform === 'darwin')
    return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : undefined
  if (platform === 'linux')
    return arch === 'x64' ? 'linux64' : arch === 'arm64' ? 'linux-arm64' : undefined
  // Windows on Arm runs the x64 build under emulation.
  if (platform === 'win32')
    return arch === 'ia32' ? 'win32' : arch === 'x64' || arch === 'arm64' ? 'win64' : undefined
  return undefined
}

export function headlessShellRoot(dataDir: string): string {
  return join(dataDir, 'dev-runtime', 'browser', 'headless-shell')
}

function executableName(platformName: string): string {
  return platformName.startsWith('win') ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
}

export function headlessShellDownloadUrl(shellPin: HeadlessShellPin, platformName: string): string {
  return shellPin.url
    .replaceAll('{version}', shellPin.version)
    .replaceAll('{platform}', platformName)
}

type InstallRecord = Readonly<{
  version: string
  platform: string
  archiveSha256: string
  executable: string
  executableSha256: string
}>

const RECORD = 'adea-install.json'

// Hashing a 200 MB binary on every lane start is redone only when its file identity changes.
const executableDigests = new Map<string, Readonly<{ identity: string; digest: string }>>()

function fileIdentity(path: string): string {
  const info = statSync(path, { bigint: true })
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function executableDigest(path: string): string {
  const identity = fileIdentity(path)
  const known = executableDigests.get(path)
  if (known?.identity === identity) return known.digest
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (fileIdentity(path) === identity) executableDigests.set(path, { identity, digest })
  return digest
}

/**
 * The installed headless shell's executable when the install matches the pin and its executable
 * still has the digest recorded at install; undefined when it is missing or does not match.
 */
export function verifiedHeadlessShell(
  dataDir: string,
  platformName: string,
  shellPin: HeadlessShellPin = HEADLESS_SHELL_PIN
): string | undefined {
  const expected = shellPin.platforms[platformName]
  if (!expected) return undefined
  const directory = join(headlessShellRoot(dataDir), shellPin.version, platformName)
  const recordPath = join(directory, RECORD)
  if (!existsSync(recordPath)) return undefined
  let record: InstallRecord
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8')) as InstallRecord
  } catch {
    return undefined
  }
  if (
    record.version !== shellPin.version ||
    record.platform !== platformName ||
    record.archiveSha256 !== expected.sha256 ||
    typeof record.executable !== 'string' ||
    typeof record.executableSha256 !== 'string'
  )
    return undefined
  const executable = join(directory, ...record.executable.split('/'))
  try {
    return executableDigest(executable) === record.executableSha256 ? executable : undefined
  } catch {
    return undefined
  }
}

export type HeadlessShellProgress = Readonly<{
  phase: 'downloading' | 'verifying' | 'unpacking'
  receivedBytes: number
  totalBytes: number
}>

/** The part of `fetch` the download uses; injectable for tests. */
export type HeadlessShellFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> }
) => Promise<
  Readonly<{ ok: boolean; status: number; url: string; body: ReadableStream<Uint8Array> | null }>
>

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * Streams the pinned archive to `part`, resuming from what an earlier attempt left there. Refuses a
 * redirect off the pinned host and anything past the pinned size.
 */
async function downloadArchive(
  url: string,
  part: string,
  expected: Readonly<{ bytes: number }>,
  options: Readonly<{
    host: string
    fetch: HeadlessShellFetch
    onProgress?: (progress: HeadlessShellProgress) => void
  }>
): Promise<void> {
  let have = 0
  try {
    have = (await stat(part)).size
  } catch {
    have = 0
  }
  if (have > expected.bytes) {
    await rm(part, { force: true })
    have = 0
  }
  if (have === expected.bytes) return
  const response = await options.fetch(url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    headers: have > 0 ? { range: `bytes=${have}-` } : {},
  })
  if (!response.body || !(response.ok || response.status === 206)) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`the browser download failed (HTTP ${response.status})`)
  }
  if (new URL(response.url || url).hostname !== options.host) {
    await response.body.cancel().catch(() => undefined)
    throw new Error(`the browser download was redirected away from ${options.host}`)
  }
  // A server that ignores the range sends the whole archive again.
  if (response.status !== 206) have = 0
  const file = await open(part, have > 0 ? 'a' : 'w', 0o600)
  let received = have
  let reported = 0
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength
      if (received > expected.bytes) throw new Error('the browser download is larger than pinned')
      await file.write(chunk)
      if (received - reported >= 512 * 1024 || received === expected.bytes) {
        reported = received
        options.onProgress?.({
          phase: 'downloading',
          receivedBytes: received,
          totalBytes: expected.bytes,
        })
      }
    }
  } finally {
    await file.close()
  }
  if (received !== expected.bytes) throw new Error('the browser download ended early')
}

type ZipEntry = Readonly<{
  name: string
  method: number
  compressedSize: number
  size: number
  localOffset: number
  mode: number
}>

/** Finds a (non-ZIP64) archive's end record in its last bytes: entry count, directory size, offset. */
export function zipEndRecord(
  tail: Uint8Array,
  archiveBytes: number
): Readonly<{ count: number; size: number; offset: number }> {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  for (let at = tail.byteLength - 22; at >= 0; at -= 1)
    if (view.getUint32(at, true) === 0x06054b50) {
      const record = {
        count: view.getUint16(at + 10, true),
        size: view.getUint32(at + 12, true),
        offset: view.getUint32(at + 16, true),
      }
      if (record.offset + record.size > archiveBytes)
        throw new Error('the zip directory is out of range')
      return record
    }
  throw new Error('the browser archive has no zip directory')
}

/** Reads `count` entries from a zip central directory. */
export function readZipDirectory(directory: Uint8Array, count: number): ZipEntry[] {
  const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength)
  const decoder = new TextDecoder()
  const entries: ZipEntry[] = []
  let at = 0
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > directory.byteLength || view.getUint32(at, true) !== 0x02014b50)
      throw new Error('the zip directory is corrupt')
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    entries.push({
      name: decoder.decode(directory.subarray(at + 46, at + 46 + nameLength)),
      method: view.getUint16(at + 10, true),
      compressedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      localOffset: view.getUint32(at + 42, true),
      mode: (view.getUint32(at + 38, true) >>> 16) & 0xffff,
    })
    at += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** An entry's path inside `root`, refusing absolute paths, `..`, links and other non-files. */
export function safeEntryPath(
  root: string,
  entry: Pick<ZipEntry, 'name' | 'mode'>
): string | undefined {
  const name = entry.name.replaceAll('\\', '/')
  if (name.endsWith('/')) return undefined
  const type = entry.mode & 0o170000
  if (type !== 0 && type !== 0o100000)
    throw new Error(`the browser archive holds a non-file: ${name}`)
  if (isAbsolute(name) || /^[a-z]:/i.test(name) || name.split('/').includes('..'))
    throw new Error(`the browser archive holds an unsafe path: ${name}`)
  const path = normalize(join(root, ...name.split('/')))
  if (!path.startsWith(root + sep))
    throw new Error(`the browser archive escapes its folder: ${name}`)
  return path
}

async function unzip(archivePath: string, into: string): Promise<void> {
  const archiveBytes = (await stat(archivePath)).size
  const handle = await open(archivePath, 'r')
  try {
    const tailBytes = Math.min(archiveBytes, 66_000)
    const tail = new Uint8Array(tailBytes)
    await handle.read(tail, 0, tailBytes, archiveBytes - tailBytes)
    const end = zipEndRecord(tail, archiveBytes)
    const directory = new Uint8Array(end.size)
    await handle.read(directory, 0, end.size, end.offset)
    const entries = readZipDirectory(directory, end.count)
    for (const entry of entries) {
      const path = safeEntryPath(into, entry)
      if (!path) continue
      if (entry.method !== 0 && entry.method !== 8)
        throw new Error(`the browser archive uses an unsupported compression (${entry.method})`)
      const header = new Uint8Array(30)
      await handle.read(header, 0, 30, entry.localOffset)
      const local = new DataView(header.buffer)
      if (local.getUint32(0, true) !== 0x04034b50) throw new Error('the browser archive is corrupt')
      const dataOffset =
        entry.localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const source = createReadStream(archivePath, {
        start: dataOffset,
        end: dataOffset + entry.compressedSize - 1,
      })
      const target = createWriteStream(path, { mode: 0o600 })
      if (entry.compressedSize === 0) {
        target.end()
        await new Promise((resolve, reject) => target.on('finish', resolve).on('error', reject))
      } else if (entry.method === 8) await pipeline(source, createInflateRaw(), target)
      else await pipeline(source, target)
      if ((await stat(path)).size !== entry.size)
        throw new Error(`the browser archive entry ${entry.name} did not unpack whole`)
      // Owner-only, keeping the executable bits the archive records.
      await chmod(path, entry.mode & 0o111 ? 0o700 : 0o600)
    }
  } finally {
    await handle.close()
  }
}

/** One install at a time per install folder, shared by every lane that asks while it runs. */
const installs = new Map<string, Promise<string>>()

/**
 * The verified headless shell for this host, downloading and installing it first when needed.
 * A failed attempt leaves its partial download for the next one to resume.
 */
export function ensureHeadlessShell(
  options: Readonly<{
    dataDir: string
    platform?: NodeJS.Platform
    arch?: string
    pin?: HeadlessShellPin
    fetch?: HeadlessShellFetch
    onProgress?: (progress: HeadlessShellProgress) => void
  }>
): Promise<string> {
  const shellPin = options.pin ?? HEADLESS_SHELL_PIN
  const platformName = cftPlatform(
    options.platform ?? process.platform,
    options.arch ?? process.arch
  )
  if (!platformName || !shellPin.platforms[platformName])
    return Promise.reject(
      Object.assign(new Error('Chrome for Testing has no headless shell for this platform'), {
        code: 'capability_unavailable',
      })
    )
  const root = headlessShellRoot(options.dataDir)
  const key = join(root, shellPin.version, platformName)
  const running = installs.get(key)
  if (running) return running
  const task = (async () => {
    const ready = verifiedHeadlessShell(options.dataDir, platformName, shellPin)
    if (ready) return ready
    const expected = shellPin.platforms[platformName]!
    await mkdir(root, { recursive: true, mode: 0o700 })
    const part = join(root, `${shellPin.version}-${platformName}.zip.part`)
    await downloadArchive(headlessShellDownloadUrl(shellPin, platformName), part, expected, {
      host: shellPin.host,
      fetch: options.fetch ?? (fetch as unknown as HeadlessShellFetch),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    })
    options.onProgress?.({
      phase: 'verifying',
      receivedBytes: expected.bytes,
      totalBytes: expected.bytes,
    })
    const digest = await sha256File(part)
    if (digest !== expected.sha256) {
      // A corrupt or substituted archive is never resumed from.
      await rm(part, { force: true })
      throw new Error('the browser download does not match its pinned digest')
    }
    options.onProgress?.({
      phase: 'unpacking',
      receivedBytes: expected.bytes,
      totalBytes: expected.bytes,
    })
    const staging = join(root, `.staging-${randomBytes(6).toString('hex')}`)
    await mkdir(staging, { recursive: true, mode: 0o700 })
    try {
      await unzip(part, staging)
      const relative = `chrome-headless-shell-${platformName}/${executableName(platformName)}`
      const executable = join(staging, ...relative.split('/'))
      if (!existsSync(executable)) throw new Error('the browser archive has no headless shell')
      await chmod(executable, 0o700)
      const record: InstallRecord = {
        version: shellPin.version,
        platform: platformName,
        archiveSha256: digest,
        executable: relative,
        executableSha256: createHash('sha256')
          .update(await readFile(executable))
          .digest('hex'),
      }
      await writeFile(join(staging, RECORD), `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      })
      await mkdir(dirname(key), { recursive: true, mode: 0o700 })
      // A stale or broken install in the way is replaced whole.
      await rm(key, { recursive: true, force: true })
      await rename(staging, key)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    await rm(part, { force: true })
    const installed = verifiedHeadlessShell(options.dataDir, platformName, shellPin)
    if (!installed) throw new Error('the installed browser did not verify')
    return installed
  })()
  installs.set(key, task)
  task.then(
    () => installs.delete(key),
    () => installs.delete(key)
  )
  return task
}
