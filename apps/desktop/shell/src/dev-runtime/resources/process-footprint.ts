// Per-process memory without the pages it only shares: on macOS the physical footprint
// (`ri_phys_footprint`), the number Activity Monitor's Memory column and `footprint(1)` show; on
// Linux the kernel's own split of the resident set.
//
// `ps` reports the resident set size, which counts every resident page a process maps, shared
// ones included. Every Chromium process (the window's CEF helpers, a browser pane's Chrome and its
// renderers) maps the same framework, and every Bun process the same runtime, so a sum of RSS over
// Adea's process tree counts those shared pages once per process and reads well above what the
// tree really holds. The footprint counts what a process owns (dirty and compressed memory, its
// share of IOSurface and GPU memory), so a sum of footprints is a fair total.
//
// `proc_pid_rusage` answers for processes of the calling user without any entitlement. Anything
// else (another platform, a process that is gone or belongs to another user, a libSystem that
// does not bind) answers undefined, and the caller falls back to RSS for that process.
import { dlopen, FFIType } from 'bun:ffi'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inFlatpak } from '../../flatpak-host'

const LIBSYSTEM = '/usr/lib/libSystem.B.dylib'
/** `RUSAGE_INFO_V0`: the oldest flavor that carries `ri_phys_footprint`. */
const RUSAGE_INFO_V0 = 0
/** `rusage_info_v0` is 96 bytes; the buffer leaves room so a larger layout can never overrun it. */
const RUSAGE_BUFFER_BYTES = 256
/** `ri_uuid[16]` then seven `uint64_t` fields come before `ri_phys_footprint`. */
const PHYS_FOOTPRINT_OFFSET = 16 + 7 * 8

/** The footprint of `pid` in bytes, or undefined when it cannot be read. */
export type FootprintReader = (pid: number) => number | undefined

/** Reads `ri_phys_footprint` out of a `rusage_info_v0` buffer. */
export function physFootprintFrom(buffer: Uint8Array): number | undefined {
  if (buffer.byteLength < PHYS_FOOTPRINT_OFFSET + 8) return undefined
  const value = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getBigUint64(
    PHYS_FOOTPRINT_OFFSET,
    true
  )
  const bytes = Number(value)
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined
}

let bound: FootprintReader | null | undefined

/**
 * The macOS footprint reader, bound once; undefined off macOS or when libSystem does not bind (the
 * inventory then reports resident bytes, as it did before).
 */
export function macFootprintReader(platform: NodeJS.Platform = process.platform) {
  if (platform !== 'darwin') return undefined
  if (bound !== undefined) return bound ?? undefined
  try {
    const { symbols } = dlopen(LIBSYSTEM, {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    })
    const buffer = new Uint8Array(RUSAGE_BUFFER_BYTES)
    bound = (pid) => {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
      buffer.fill(0)
      // A typed array passed for a pointer argument is pinned for the call (bun:ffi).
      if (symbols.proc_pid_rusage(pid, RUSAGE_INFO_V0, buffer) !== 0) return undefined
      return physFootprintFrom(buffer)
    }
  } catch {
    bound = null
  }
  return bound ?? undefined
}

/**
 * The Linux reader: a process's anonymous and shared-memory pages (`RssAnon` + `RssShmem` in
 * `/proc/<pid>/status`), without the program and library files every process of one app maps.
 * `smaps_rollup` divides shared pages exactly but walks the whole address space on each read.
 */
export function linuxFootprintReader(procRoot = '/proc'): FootprintReader {
  const readStatus = inFlatpak()
    ? hostStatusReader()
    : (pid: number) => readFileSync(join(procRoot, String(pid), 'status'), 'utf8')
  return (pid) => {
    let status: string
    try {
      status = readStatus(pid)
    } catch {
      return undefined
    }
    const anonymous = /^RssAnon:\s+(\d+) kB$/m.exec(status)?.[1]
    const shared = /^RssShmem:\s+(\d+) kB$/m.exec(status)?.[1]
    // A kernel before 4.5 has neither, nor has a process that ended and waits for its parent.
    return anonymous === undefined || shared === undefined
      ? undefined
      : (Number(anonymous) + Number(shared)) * 1024
  }
}

/** One inventory asks for every process in a row; all of them come from one listing. */
const LISTING_MS = 1_000

/** The memory lines of each process on the computer, which a Flatpak's own /proc does not list. */
function hostStatusReader(): (pid: number) => string {
  let listing = new Map<number, string>()
  let listedAt = -Infinity
  return (pid) => {
    if (performance.now() - listedAt > LISTING_MS) {
      const { stdout } = spawnSync(
        '/bin/sh',
        ['-c', "grep -sE '^Rss(Anon|Shmem):' /proc/[0-9]*/status"],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
      )
      listing = new Map()
      for (const [, id, line] of (stdout ?? '').matchAll(/^\/proc\/(\d+)\/status:(.*)$/gm))
        listing.set(Number(id), `${listing.get(Number(id)) ?? ''}${line}\n`)
      listedAt = performance.now()
    }
    return listing.get(pid) ?? ''
  }
}
