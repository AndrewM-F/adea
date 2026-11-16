import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  open,
  lstat,
  readdir,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { constants } from 'node:fs'
import * as tar from 'tar'
import * as yauzl from 'yauzl'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
const consume = (stream, bytes) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => stream.abort(new Error('Archive processing timed out')), 30000)
    stream.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    stream.on('close', () => {
      clearTimeout(timer)
      resolve()
    })
    stream.end(bytes)
  })

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

export async function managedPiFileManifest(root, { windows = false } = {}) {
  const rows = []
  let total = 0
  if (!(await lstat(root)).isDirectory())
    throw new Error('Installed payload root is not a directory')
  async function walk(directory, prefix = '') {
    for (const name of await readdir(directory)) {
      const path = prefix ? `${prefix}/${name}` : name
      if (path === 'payload-manifest.json' || path === 'manifest.json') continue
      const absolute = join(directory, name)
      const info = await lstat(absolute)
      if (info.isDirectory()) {
        rows.push({ path, type: 'directory' })
        await walk(absolute, path)
      } else if (info.isFile()) {
        const handle = await open(
          absolute,
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
        )
        try {
          const before = await handle.stat()
          if (!before.isFile() || before.dev !== info.dev || before.ino !== info.ino)
            throw new Error('Installed payload changed during verification')
          if (total + before.size > 512 * 1024 * 1024)
            throw new Error('Installed payload exceeds limit')
          const hash = createHash('sha256')
          const buffer = Buffer.alloc(65536)
          let size = 0
          while (true) {
            const { bytesRead } = await handle.read(buffer)
            if (!bytesRead) break
            size += bytesRead
            total += bytesRead
            if (total > 512 * 1024 * 1024 || size > before.size)
              throw new Error('Installed payload exceeds limit or changed during verification')
            hash.update(buffer.subarray(0, bytesRead))
          }
          const after = await handle.stat()
          if (
            size !== before.size ||
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs ||
            after.ctimeMs !== before.ctimeMs
          )
            throw new Error('Installed payload changed during verification')
          rows.push({
            path,
            type: 'file',
            size,
            sha256: hash.digest('hex'),
            executable: windows ? false : Boolean(before.mode & 0o100),
          })
        } finally {
          await handle.close()
        }
      } else throw new Error('Installed payload contains a nonregular entry')
      if (rows.length > 10000) throw new Error('Installed payload has too many entries')
    }
  }
  await walk(root)
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return JSON.stringify(rows)
}

export async function verifyManagedPiTree(root, manifestSha256, options) {
  try {
    return digest(await managedPiFileManifest(root, options)) === manifestSha256
  } catch {
    return false
  }
}

export async function probeManagedPiVersion(executable) {
  const home = await mkdtemp(join(tmpdir(), 'managed-pi-version-'))
  try {
    const { stdout } = await promisify(execFile)(executable, ['--version'], {
      timeout: 10000,
      maxBuffer: 4096,
      cwd: home,
      env: {
        HOME: home,
        PATH:
          process.platform === 'win32' && process.env.SystemRoot
            ? join(process.env.SystemRoot, 'System32')
            : '/usr/bin:/bin',
        ...(process.platform === 'win32'
          ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home }
          : {}),
        PI_AGENT_DIR: join(home, 'agent'),
        PI_OFFLINE: '1',
      },
    })
    return stdout.trim()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** Extracts a ZIP into a private staging directory, checking every entry before writing it. */
async function extractWindowsZip(bytes, staging) {
  const zip = await yauzl.fromBufferPromise(bytes, {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  })
  const entries = new Set()
  const paths = new Map()
  let expanded = 0
  const deadline = Date.now() + 30_000
  for await (const entry of zip.eachEntry()) {
    const directory = entry.fileName.endsWith('/')
    const path = entry.fileName.replace(/\/$/, '')
    const parts = path.split('/')
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000
    const kind = directory ? 0o040000 : 0o100000
    const key = path.toLowerCase()
    if (
      !path ||
      path.includes('\\') ||
      posix.isAbsolute(path) ||
      parts.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /[<>:"|?*]/.test(part) ||
          [...part].some((character) => character.charCodeAt(0) < 32) ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
      ) ||
      key === 'manifest.json' ||
      key === 'payload-manifest.json' ||
      (entry.externalFileAttributes & 0x400) !== 0 ||
      (mode !== 0 && mode !== kind) ||
      entries.has(key)
    )
      throw new Error('Unsafe archive entry')
    if (Date.now() > deadline) throw new Error('Archive processing timed out')
    for (let count = 1; count <= parts.length; count += 1) {
      const spelling = parts.slice(0, count).join('/')
      const previous = paths.get(spelling.toLowerCase())
      if (previous !== undefined && previous !== spelling) throw new Error('Unsafe archive entry')
      paths.set(spelling.toLowerCase(), spelling)
    }
    if (
      (directory && entry.uncompressedSize !== 0) ||
      entries.size >= 10000 ||
      expanded + entry.uncompressedSize > 512 * 1024 * 1024
    )
      throw new Error('Archive expansion limit exceeded')
    entries.add(key)
    const target = join(staging, ...parts)
    if (directory) {
      await mkdir(target, { recursive: true, mode: 0o700 })
      continue
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const output = await open(target, 'wx', 0o600)
    try {
      const stream = await zip.openReadStreamPromise(entry)
      let written = 0
      for await (const chunk of stream) {
        if (Date.now() > deadline) throw new Error('Archive processing timed out')
        written += chunk.byteLength
        expanded += chunk.byteLength
        if (written > entry.uncompressedSize || expanded > 512 * 1024 * 1024)
          throw new Error('Archive expansion limit exceeded')
        let offset = 0
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await output.write(chunk, offset)
          if (bytesWritten <= 0) throw new Error('Archive extraction write made no progress')
          offset += bytesWritten
        }
      }
      if (written !== entry.uncompressedSize) throw new Error('Archive entry size mismatch')
    } finally {
      await output.close()
    }
  }
  if (!entries.has('pi.exe') || !entries.has('package.json'))
    throw new Error('Incomplete standalone Pi distribution')
  return { files: entries.size, expandedBytes: expanded }
}

// Standalone distribution staging: requires an exact verified pin, never resolves "latest" at install time.
// Call only with an Adea-owned destination and a platform-appropriate version probe.
export async function stageManagedPi({
  archive,
  sha256,
  version,
  destination,
  probeVersion = probeManagedPiVersion,
  manifestSha256,
  format = 'tar.gz',
}) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid archive digest')
  const handle = await open(archive, constants.O_RDONLY | constants.O_NONBLOCK)
  let bytes
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 128 * 1024 * 1024) throw new Error('Invalid archive file')
    const chunks = []
    let total = 0
    while (true) {
      const chunk = Buffer.alloc(65536)
      const { bytesRead } = await handle.read(chunk)
      if (!bytesRead) break
      total += bytesRead
      if (total > 128 * 1024 * 1024) throw new Error('Compressed archive limit exceeded')
      chunks.push(chunk.subarray(0, bytesRead))
    }
    bytes = Buffer.concat(chunks)
  } finally {
    await handle.close()
  }
  if (bytes.length > 128 * 1024 * 1024) throw new Error('Compressed archive limit exceeded')
  if (digest(bytes) !== sha256) throw new Error('Archive digest mismatch')
  if (format !== 'tar.gz' && format !== 'zip') throw new Error('Unsupported archive format')
  const entries = new Map()
  let expanded = 0
  let invalid
  let reader
  if (format === 'tar.gz') {
    reader = tar.t({
      strict: true,
      onentry(entry) {
        const path = entry.path.replace(/\/$/, '')
        const parts = path.split('/')
        if (
          !path ||
          path.includes('\\') ||
          path.includes('\0') ||
          posix.isAbsolute(path) ||
          parts.some((part) => !part || part === '.' || part === '..') ||
          parts[0] !== 'pi' ||
          !['File', 'Directory'].includes(entry.type) ||
          entries.has(path)
        ) {
          invalid = 'Unsafe archive entry'
        }
        expanded += entry.size
        if (expanded > 512 * 1024 * 1024 || entries.size >= 10000)
          invalid = 'Archive expansion limit exceeded'
        if (invalid) {
          reader.abort(new Error(invalid))
          return
        }
        entries.set(path, entry.type)
      },
    })
    await consume(reader, bytes)
    if (invalid) throw new Error(invalid)
    if (entries.get('pi/pi') !== 'File' || entries.get('pi/package.json') !== 'File')
      throw new Error('Incomplete standalone Pi distribution')
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(dirname(destination), '.managed-pi-'))
  try {
    let extraction = { files: entries.size, expandedBytes: expanded }
    if (format === 'zip') extraction = await extractWindowsZip(bytes, staging)
    else
      await consume(
        tar.x({
          cwd: staging,
          strip: 1,
          strict: true,
          preserveOwner: false,
          noChmod: false,
          noMtime: true,
        }),
        bytes
      )
    const manifest = JSON.parse(await readFile(join(staging, 'package.json'), 'utf8'))
    if (manifest.version !== version) throw new Error('Package version mismatch')
    if ((await probeVersion(join(staging, format === 'zip' ? 'pi.exe' : 'pi'))).trim() !== version)
      throw new Error('Executable version mismatch')
    const payloadManifest = await managedPiFileManifest(staging, { windows: format === 'zip' })
    if (manifestSha256 && digest(payloadManifest) !== manifestSha256)
      throw new Error('Distribution resource manifest mismatch')
    await writeFile(join(staging, 'payload-manifest.json'), payloadManifest, { mode: 0o600 })
    // This helper intentionally refuses replacing an installation; the driver owns rollback.
    try {
      await lstat(destination)
      throw new Error('Destination already exists')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    await rename(staging, destination)
    return { version, sha256, ...extraction }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}
