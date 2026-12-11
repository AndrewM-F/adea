// Unpacks an app archive (.tar.gz) into a fresh directory, streaming, with every guard an
// untrusted archive needs even after its digest matched a signed catalog entry (a signing mistake
// must not be able to write outside the app's folder):
//
// - only regular files and directories; links, devices and FIFOs are refused;
// - every path must be a clean relative package path (manifest.ts `isPackagePath`);
// - one shared top-level folder (`adea-design/...`) is stripped, so both layouts work;
// - a path may appear once, and never both as a file and as a folder;
// - the unpacked size and file count are capped by the catalog entry, so a gzip bomb stops early;
// - files are created with O_EXCL under a directory this process just made, modes 0644 or 0755.
//
// Formats: POSIX ustar, GNU long names (`L`) and pax extended headers (`x`, `path` and `size`
// only). Anything else in a header is ignored or refused.
import { closeSync, createReadStream, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createGunzip } from 'node:zlib'

import { isPackagePath } from './manifest'

const BLOCK = 512

export type UnpackLimits = Readonly<{ maxBytes: number; maxFiles: number }>

type UnpackRefusal =
  | 'archive_corrupt'
  | 'archive_link'
  | 'archive_path'
  | 'archive_duplicate'
  | 'archive_too_large'

class UnpackError extends Error {
  constructor(
    readonly code: UnpackRefusal,
    detail: string
  ) {
    super(`${code}: ${detail}`)
  }
}

export type UnpackedFile = Readonly<{ path: string; bytes: number; executable: boolean }>

type Entry = { name: string; type: string; size: number; mode: number }

function octal(field: Buffer): number {
  // GNU base-256 sizes (high bit set) only appear past 8 GiB; refuse them.
  if (field[0] !== undefined && field[0] & 0x80) return Number.NaN
  const text = field.toString('ascii').replace(/\0.*$/s, '').trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) return Number.NaN
  return Number.parseInt(text, 8)
}

function cString(field: Buffer): string {
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8')
}

function checksumValid(header: Buffer): boolean {
  const stored = octal(header.subarray(148, 156))
  let sum = 0
  for (let index = 0; index < BLOCK; index++)
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] as number)
  return stored === sum
}

function parsePax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const length = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10)
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length)
      throw new UnpackError('archive_corrupt', 'pax record')
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1)
    offset += length
  }
  return records
}

/**
 * Streams `archive` (gzip-compressed tar) into `destination`, which must not exist yet. Returns
 * every file written, with paths relative to `destination` after the shared top folder is
 * stripped. On any refusal the caller removes `destination`.
 */
export async function unpackTarGz(
  archive: string,
  destination: string,
  limits: UnpackLimits
): Promise<readonly UnpackedFile[]> {
  // Pass 1 collects headers and decides whether to strip a shared top folder; pass 2 writes.
  // Two passes keep the stripping decision honest without buffering file bodies.
  const names: string[] = []
  await walk(archive, limits, (entry) => {
    names.push(entry.name)
  })
  const top = sharedTopFolder(names)

  mkdirSync(destination, { recursive: false, mode: 0o755 })
  const written = new Map<string, UnpackedFile>()
  const folders = new Set<string>()
  let current: { fd: number; path: string; remaining: number } | null = null

  await walk(
    archive,
    limits,
    (entry) => {
      const path = top ? entry.name.slice(top.length + 1) : entry.name
      if (path === '') return // the shared top folder itself
      if (!isPackagePath(path)) throw new UnpackError('archive_path', path)
      if (written.has(path) || folders.has(path)) throw new UnpackError('archive_duplicate', path)
      for (let parent = dirname(path); parent !== '.'; parent = dirname(parent))
        if (written.has(parent)) throw new UnpackError('archive_duplicate', parent)
      const target = join(destination, ...path.split('/'))
      if (entry.type === '5') {
        folders.add(path)
        mkdirSync(target, { recursive: true, mode: 0o755 })
        return
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
      const executable = (entry.mode & 0o111) !== 0
      const fd = openSync(target, 'wx', executable ? 0o755 : 0o644)
      written.set(path, Object.freeze({ path, bytes: entry.size, executable }))
      if (entry.size === 0) closeSync(fd)
      else current = { fd, path, remaining: entry.size }
    },
    (chunk) => {
      if (!current) return
      writeSync(current.fd, chunk)
      current.remaining -= chunk.length
      if (current.remaining === 0) {
        closeSync(current.fd)
        current = null
      }
    }
  ).finally(() => {
    if (current) closeSync(current.fd)
  })
  return [...written.values()]
}

function sharedTopFolder(names: readonly string[]): string | null {
  const firsts = new Set(names.map((name) => name.split('/')[0]))
  if (firsts.size !== 1) return null
  const [first] = firsts
  if (!first || !names.every((name) => name === first || name.startsWith(`${first}/`))) return null
  // A single file at the root is not a folder to strip.
  return names.some((name) => name.startsWith(`${first}/`)) ? first : null
}

/** Parses the archive, calling `onEntry` per file or folder and `onData` with each file body chunk. */
async function walk(
  archive: string,
  limits: UnpackLimits,
  onEntry: (entry: Entry) => void,
  onData?: (chunk: Buffer) => void
): Promise<void> {
  let pending: Buffer = Buffer.alloc(0)
  let total = 0
  let files = 0
  let body: {
    remaining: number
    padding: number
    capture: Buffer[] | null
    entry: Entry | null
  } | null = null
  let longName: string | null = null
  let pax: Record<string, string> = {}
  let ended = false

  const consume = (): void => {
    while (!ended) {
      if (body) {
        if (body.remaining > 0) {
          if (pending.length === 0) return
          const take = Math.min(body.remaining, pending.length)
          const chunk = pending.subarray(0, take)
          if (body.capture) body.capture.push(Buffer.from(chunk))
          else if (onData && body.entry?.type !== '5') onData(chunk)
          body.remaining -= take
          pending = pending.subarray(take)
          if (body.remaining > 0) return
        }
        if (pending.length < body.padding) return
        pending = pending.subarray(body.padding)
        const captured = body.capture ? Buffer.concat(body.capture) : null
        const kind = body.entry === null && captured ? (body as { kind?: string }).kind : undefined
        body = null
        if (captured && kind === 'L') longName = cString(captured)
        else if (captured && kind === 'x') pax = parsePax(captured)
        continue
      }
      if (pending.length < BLOCK) return
      const header = pending.subarray(0, BLOCK)
      pending = pending.subarray(BLOCK)
      if (header.every((byte) => byte === 0)) {
        ended = true
        return
      }
      if (!checksumValid(header)) throw new UnpackError('archive_corrupt', 'header checksum')
      const type = String.fromCharCode(header[156] ?? 0) || '0'
      let size = octal(header.subarray(124, 136))
      if (!Number.isSafeInteger(size) || size < 0) throw new UnpackError('archive_corrupt', 'size')
      const padding = (BLOCK - (size % BLOCK)) % BLOCK

      if (type === 'L' || type === 'x' || type === 'g') {
        if (size > 64 * 1024) throw new UnpackError('archive_corrupt', 'extended header too large')
        const capture: Buffer[] = []
        body = Object.assign(
          { remaining: size, padding, capture: type === 'g' ? null : capture, entry: null },
          { kind: type }
        )
        continue
      }
      if (type === '1' || type === '2')
        throw new UnpackError('archive_link', cString(header.subarray(0, 100)))
      if (type !== '0' && type !== '\0' && type !== '5' && type !== '7')
        throw new UnpackError('archive_link', `entry type ${JSON.stringify(type)}`)

      const prefix = cString(header.subarray(345, 500))
      const shortName = cString(header.subarray(0, 100))
      let name = pax.path ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName)
      if (pax.size !== undefined) {
        size = Number(pax.size)
        if (!Number.isSafeInteger(size) || size < 0)
          throw new UnpackError('archive_corrupt', 'pax size')
      }
      longName = null
      pax = {}
      name = name.replace(/^\.\//, '')
      const isFolder = type === '5'
      if (isFolder) name = name.replace(/\/+$/, '')
      if (name === '' || name === '.') {
        body = { remaining: 0, padding: 0, capture: null, entry: null }
        continue
      }
      if (!isFolder) {
        files += 1
        total += size
        if (files > limits.maxFiles || total > limits.maxBytes)
          throw new UnpackError('archive_too_large', `${files} files, ${total} bytes`)
      }
      const entry: Entry = {
        name,
        type: isFolder ? '5' : '0',
        size: isFolder ? 0 : size,
        mode: octal(header.subarray(100, 108)),
      }
      onEntry(entry)
      body = {
        remaining: entry.size,
        padding: (BLOCK - (entry.size % BLOCK)) % BLOCK,
        capture: null,
        entry,
      }
    }
  }

  const stream = createReadStream(archive).pipe(createGunzip())
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    consume()
    if (ended) {
      stream.destroy()
      break
    }
  }
  if (!ended && (body || pending.length > 0)) throw new UnpackError('archive_corrupt', 'truncated')
}
