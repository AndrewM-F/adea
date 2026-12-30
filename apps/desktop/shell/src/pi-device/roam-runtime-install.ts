// Pi Roam's official release for this machine, downloaded on first use into
// `<data dir>/roam-runtime/<build>-<system>/` and never bundled with the app.
//
// roam-runtime-pin.json is a reviewed copy of one stable manifest: the build, its source commit and
// every archive's size and SHA-256. The app never reads the live manifest, so a new upstream release
// reaches people only through a reviewed pin change. Archives download into `downloads/` (a retry
// resumes them), are checked against the pin before anything is unpacked, unpack into a staging
// folder in the layout Roam's own installers build, answer the release probe there, and are renamed
// into place in one step. The vendor's installer scripts are never run: nothing here touches PATH,
// the registry, a shell profile or an independent Pi Roam install. roam-fixes.ts lists the few lines
// that differ from the vendor's release.
import { createHash, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { captureOutput } from '../supervision/capture'
import { buildComponentEnv } from '../supervision/process-adapter'
import {
  DownloadRefusedError,
  downloadPinnedFile,
  sha256File,
  type DownloadFetch,
} from '../verified-download'
import { windowsSystemTool } from '../windows-owner-acl'
import { applyRoamFixes, roamFixesFor, type RoamFix } from './roam-fixes'
import {
  probeRoamRelease,
  roamReleaseCommand,
  roamReleaseIdentity,
  type StagedRoamRelease,
} from './roam-release'
import pinned from './roam-runtime-pin.json' with { type: 'json' }

type Piece = Readonly<{ file: string; sha256: string; size: number }>

export type RoamRuntimePin = Readonly<{
  channel: string
  build: string
  sha: string
  node: string
  piEnv: string
  roam: string
  pieces: Readonly<{
    'pi-roam': Piece
    node: Readonly<Record<string, Piece>>
    piEnv: Readonly<Record<string, Piece>>
  }>
}>

export const ROAM_RUNTIME_PIN: RoamRuntimePin = pinned

export type RoamRuntimeFailure =
  /** Roam publishes no build for this system. */
  | 'unsupported'
  /** No answer from the download host. A retry resumes. */
  | 'offline'
  /** The host answered, but not with the pinned file. */
  | 'download_failed'
  /** Bytes or versions differ from the pin. Nothing was installed. */
  | 'verification_failed'
  | 'disk_full'
  /** A reinstall could not replace files a running Roam still holds. */
  | 'in_use'
  | 'install_failed'
  | 'cancelled'

export class RoamRuntimeError extends Error {
  constructor(
    readonly code: RoamRuntimeFailure,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'RoamRuntimeError'
  }
}

export type RoamRuntimeStatus =
  | Readonly<{ state: 'missing' | 'ready' | 'unsupported'; build: string; totalBytes: number }>
  | Readonly<{
      state: 'installing'
      build: string
      phase: 'checking' | 'downloading' | 'unpacking' | 'verifying'
      /** While unpacking: how much of the downloaded archives was handed to `tar`. */
      receivedBytes: number
      totalBytes: number
    }>
  | Readonly<{
      state: 'failed'
      build: string
      code: RoamRuntimeFailure
      totalBytes: number
    }>

type Platform = 'darwin' | 'linux' | 'win32'

type InstallRecord = Readonly<{
  build: string
  system: string
  pinSha256: string
  files: Readonly<Record<string, string>>
}>

const RECORD = 'adea-install.json'
const PARALLEL_DOWNLOADS = 4
const PIECE_TIMEOUT_MS = 30 * 60_000
const STALL_MS = 60_000
// The unpacked release is about 420 MB; leave room for it and a margin.
const UNPACKED_BYTES = 512 * 1024 * 1024
/** Less than this left after a failed unpack: the disk ran out. */
const FULL_BYTES = 8 * 1024 * 1024
const PACKAGE_JSON = 'node_modules/@earendil-works/pi-roam/package.json'
/** Windows writes the main archive's 35,000 small files slowly, one tar at a time. Each group goes to
 * a tar of its own, and one more takes everything that no group names. More names make tar slower. */
const WINDOWS_GROUPS = [
  ['node_modules/@earendil-works/elanor-icons-react'],
  ['node_modules/@earendil-works/pi-roam', 'node_modules/@base-ui'],
  [
    'node_modules/openai',
    'node_modules/@anthropic-ai',
    'node_modules/@smithy',
    'node_modules/@aws-sdk',
  ],
]

function releasePlatform(platform: NodeJS.Platform): Platform | undefined {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32'
    ? platform
    : undefined
}

/** The manifest's name for a system, such as `darwin-arm64`; undefined where Roam has no build. */
export function roamSystem(
  platform: NodeJS.Platform,
  arch: string,
  pin: RoamRuntimePin = ROAM_RUNTIME_PIN
): string | undefined {
  const system = `${platform === 'win32' ? 'windows' : platform}-${arch}`
  return Object.hasOwn(pin.pieces.node, system) && Object.hasOwn(pin.pieces.piEnv, system)
    ? system
    : undefined
}

/** Every archive one system needs. All pi-env daemons are kept, as in the vendor's own install:
 * Roam copies the matching one to a remote machine. */
export function roamPieces(system: string, pin: RoamRuntimePin = ROAM_RUNTIME_PIN) {
  return [
    { kind: 'pi-roam' as const, ...pin.pieces['pi-roam'] },
    { kind: 'node' as const, ...pin.pieces.node[system]! },
    ...Object.values(pin.pieces.piEnv).map((piece) => ({ kind: 'pi-env' as const, ...piece })),
  ]
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code

const digests = new Map<string, Readonly<{ identity: string; digest: string }>>()

/** Node alone is 150 MB, so it is hashed again only when its file identity changes. */
async function knownDigest(path: string): Promise<string> {
  const identity = () => {
    const info = statSync(path, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  }
  const before = identity()
  const known = digests.get(path)
  if (known?.identity === before) return known.digest
  const digest = await sha256File(path)
  if (identity() === before) digests.set(path, { identity: before, digest })
  return digest
}

function failure(error: unknown, signal: AbortSignal): RoamRuntimeError {
  if (signal.aborted) return new RoamRuntimeError('cancelled', 'the Roam install was cancelled')
  if (error instanceof RoamRuntimeError) return error
  const code = errorCode(error)
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return new RoamRuntimeError('disk_full', 'not enough disk space for Roam', { cause: error })
  return new RoamRuntimeError('install_failed', 'Roam could not be installed', { cause: error })
}

/** Windows briefly refuses to rename a folder an antivirus scan still reads. */
async function moveFolder(from: string, to: string, attempts: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = errorCode(error)
      if (attempt >= attempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY'))
        throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    }
  }
}

const freeBytes = async (folder: string) => {
  const space = await statfs(folder)
  return space.bavail * space.bsize
}

/** Runs all of them at once. After a failure the rest are stopped, and have ended on return. */
async function together(
  signal: AbortSignal,
  jobs: readonly ((signal: AbortSignal) => Promise<void>)[]
): Promise<void> {
  const stop = new AbortController()
  const either = AbortSignal.any([signal, stop.signal])
  const running = jobs.map((job) => job(either))
  try {
    await Promise.all(running)
  } catch (error) {
    stop.abort()
    await Promise.allSettled(running)
    throw error
  }
}

type Run = Parameters<typeof probeRoamRelease>[1]

/** @public One owner per data directory. `ensure` is safe to call from several places at once. */
export function createRoamRuntime(
  options: Readonly<{
    dataDir: string
    platform?: NodeJS.Platform
    arch?: string
    pin?: RoamRuntimePin
    fixes?: readonly RoamFix[]
    fetch?: DownloadFetch
    run?: Run
    /** How many bytes can still be written in a folder. */
    free?: (folder: string) => Promise<number>
  }>
) {
  if (!isAbsolute(options.dataDir)) throw new Error('the Roam data directory must be absolute')
  const pin = options.pin ?? ROAM_RUNTIME_PIN
  const fixes = options.fixes ?? roamFixesFor(pin.build)
  const platform = releasePlatform(options.platform ?? process.platform)
  const system = platform && roamSystem(platform, options.arch ?? process.arch, pin)
  const pieces = system ? roamPieces(system, pin) : []
  const totalBytes = pieces.reduce((total, piece) => total + piece.size, 0)
  const pinSha256 = createHash('sha256')
    .update(JSON.stringify([pin.build, pin.sha, pin.node, pin.roam, pieces]))
    .digest('hex')
  const root = join(options.dataDir, 'roam-runtime')
  const downloads = join(root, 'downloads')
  const releaseRoot = join(root, `${pin.build}-${system ?? 'none'}`)
  const channel = new URL(pin.channel)
  const manifest = { format: 2, build: pin.build, sha: pin.sha, node: pin.node }
  const free = options.free ?? freeBytes
  const run: Run =
    options.run ??
    ((argv) =>
      captureOutput(argv, {
        // The first start of a new binary can wait on a system security scan.
        timeoutMs: 120_000,
        maxBytes: 64 * 1024,
        env: buildComponentEnv(
          process.env,
          process.platform === 'win32' && process.env.SystemRoot
            ? { SystemRoot: process.env.SystemRoot }
            : {}
        ),
        windowsHide: true,
      }))

  type Status = RoamRuntimeStatus
  let status: Status = {
    state: system ? 'missing' : 'unsupported',
    build: pin.build,
    totalBytes,
  }
  let active: { task: Promise<StagedRoamRelease>; abort: AbortController } | undefined

  const phase = (
    name: Extract<Status, { state: 'installing' }>['phase'],
    receivedBytes: number
  ) => {
    status = { state: 'installing', build: pin.build, phase: name, receivedBytes, totalBytes }
  }

  async function staged(folder: string): Promise<StagedRoamRelease> {
    const packageMetadata: unknown = JSON.parse(
      await readFile(join(folder, ...PACKAGE_JSON.split('/')), 'utf8')
    )
    const release = { releaseRoot: folder, manifest, packageMetadata, layout: 'cli' as const }
    if (roamReleaseIdentity(release).roam !== pin.roam)
      throw new RoamRuntimeError('verification_failed', 'the Roam package version is not pinned')
    return release
  }

  /** The two files every start executes, by their path below the release. */
  const entryFiles = (target: Platform) =>
    roamReleaseCommand(target, releaseRoot).map((path) =>
      path.slice(releaseRoot.length + 1).replaceAll('\\', '/')
    )

  async function installed(target: Platform): Promise<StagedRoamRelease | undefined> {
    try {
      const record = JSON.parse(await readFile(join(releaseRoot, RECORD), 'utf8')) as InstallRecord
      if (record.build !== pin.build || record.system !== system || record.pinSha256 !== pinSha256)
        return undefined
      for (const file of entryFiles(target))
        if ((await knownDigest(join(releaseRoot, ...file.split('/')))) !== record.files?.[file])
          return undefined
      return await staged(releaseRoot)
    } catch {
      // Missing, unreadable or changed: install it again.
      return undefined
    }
  }

  async function downloadAll(signal: AbortSignal): Promise<void> {
    const received = new Map<string, number>()
    const report = () =>
      phase(
        'downloading',
        [...received.values()].reduce((total, bytes) => total + bytes, 0)
      )
    report()
    const stop = new AbortController()
    const either = AbortSignal.any([signal, stop.signal])
    const queue = [...pieces]
    const worker = async () => {
      for (let piece = queue.shift(); piece; piece = queue.shift()) {
        const { file, size, sha256 } = piece
        const part = join(downloads, `${file}.part`)
        try {
          await downloadPinnedFile(`${pin.channel}/files/${file}`, part, {
            label: 'the Roam download',
            bytes: size,
            host: channel.hostname,
            fetch: options.fetch ?? (fetch as unknown as DownloadFetch),
            timeoutMs: PIECE_TIMEOUT_MS,
            stallMs: STALL_MS,
            signal: either,
            onReceived: (bytes) => {
              received.set(file, bytes)
              report()
            },
          })
        } catch (error) {
          either.throwIfAborted()
          const code = errorCode(error)
          if (code === 'ENOSPC' || code === 'EDQUOT') throw error
          const answered = error instanceof DownloadRefusedError
          throw new RoamRuntimeError(
            answered ? 'download_failed' : 'offline',
            answered ? 'the Roam download failed' : 'the Roam download host did not answer',
            { cause: error }
          )
        }
        received.set(file, size)
        report()
        if ((await sha256File(part)) !== sha256) {
          // A corrupt or substituted archive is never resumed from.
          await rm(part, { force: true })
          throw new RoamRuntimeError(
            'verification_failed',
            'a Roam download does not match its pinned digest'
          )
        }
      }
    }
    const workers = Array.from({ length: PARALLEL_DOWNLOADS }, worker)
    try {
      await Promise.all(workers)
    } catch (error) {
      stop.abort()
      // Let the others close their files, so a retry resumes whole parts.
      await Promise.allSettled(workers)
      throw error
    }
  }

  /** Bytes that each running tar has read. Parts of one archive share its size. */
  const unpacked = new Map<symbol, number>()

  /** The archive for tar's stdin, counted as tar takes it. */
  function counted(file: string, share: number): ReadableStream<Uint8Array> {
    const key = Symbol(file)
    let read = 0
    return Bun.file(join(downloads, `${file}.part`))
      .stream()
      .pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            read += chunk.byteLength
            unpacked.set(key, read * share)
            const total = [...unpacked.values()].reduce((sum, bytes) => sum + bytes, 0)
            // A second try after a failed one counts its archive again.
            phase('unpacking', Math.min(Math.round(total), totalBytes))
            controller.enqueue(chunk)
          },
        })
      )
  }

  async function unpack(
    file: string,
    into: string,
    signal: AbortSignal,
    exclude: readonly string[] = [],
    only: readonly string[] = [],
    share = 1
  ): Promise<void> {
    await mkdir(into, { recursive: true, mode: 0o700 })
    const tar = process.platform === 'win32' ? windowsSystemTool('tar') : 'tar'
    const result = await captureOutput(
      [tar, '-xzf', '-', '-C', into, ...exclude.map((path) => `--exclude=${path}`), ...only],
      {
        timeoutMs: 10 * 60_000,
        maxBytes: 64 * 1024,
        input: counted(file, share),
        signal,
        windowsHide: true,
      }
    )
    if (result.exitCode === 0) return
    // tar says why only in words. What it wrote is still there, so a full disk is still full.
    if ((await free(into)) < FULL_BYTES)
      throw new RoamRuntimeError('disk_full', 'not enough disk space for Roam')
    throw new Error('a Roam archive did not unpack')
  }

  /**
   * tar's exclude patterns match at any directory depth, but named extraction
   * arguments select only the root of the archive. A nested dependency with a
   * partition name would otherwise be omitted by every successful tar.
   */
  async function canPartitionWindowsMain(file: string, signal: AbortSignal): Promise<boolean> {
    const tar = process.platform === 'win32' ? windowsSystemTool('tar') : 'tar'
    try {
      const listing = await captureOutput([tar, '-tzf', join(downloads, `${file}.part`)], {
        timeoutMs: 60_000,
        maxBytes: 8 * 1024 * 1024,
        signal,
        windowsHide: true,
      })
      if (listing.exitCode !== 0) return false
      const groups = WINDOWS_GROUPS.flat()
      return !listing.stdout.split(/\r?\n/).some((name) => {
        const path = name.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
        // Files under a named root already have an owner; only the remainder can lose one.
        if (groups.some((group) => path === group || path.startsWith(`${group}/`))) return false
        const folded = path.toLowerCase()
        return groups.some((group) => folded.endsWith(`/${group}`) || folded.includes(`/${group}/`))
      })
    } catch {
      signal.throwIfAborted()
      // A listing that cannot be bounded or read is not evidence of disjoint groups.
      return false
    }
  }

  async function unpackMainOnWindows(
    file: string,
    folder: string,
    signal: AbortSignal
  ): Promise<void> {
    // As the vendor's install.ps1 does: Windows gets real files where the archive has links.
    const links = [
      'bin/pi-roam',
      'node_modules/@esbuild',
      'node_modules/@earendil-works/pi-env/bin',
    ]
    if (!(await canPartitionWindowsMain(file, signal))) {
      await unpack(file, folder, signal, links)
      return
    }
    const share = 1 / (WINDOWS_GROUPS.length + 1)
    try {
      await together(signal, [
        (either) => unpack(file, folder, either, [...links, ...WINDOWS_GROUPS.flat()], [], share),
        ...WINDOWS_GROUPS.map(
          (group) => (either: AbortSignal) => unpack(file, folder, either, links, group, share)
        ),
      ])
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RoamRuntimeError) throw error
      // For example a release without one of the named folders. One tar takes them all.
      await unpack(file, folder, signal, links)
    }
  }

  async function assemble(target: Platform, folder: string, signal: AbortSignal): Promise<void> {
    const windows = target === 'win32'
    const jobs = pieces.map((piece) => async (stop: AbortSignal) => {
      stop.throwIfAborted()
      if (piece.kind === 'node') await unpack(piece.file, join(folder, 'node'), stop)
      else if (piece.kind === 'pi-env')
        await unpack(
          piece.file,
          windows
            ? join(folder, 'node_modules', '@earendil-works', 'pi-env', 'bin')
            : join(folder, 'pi-env'),
          stop
        )
      else if (windows) await unpackMainOnWindows(piece.file, folder, stop)
      else await unpack(piece.file, folder, stop)
    })
    if (windows) await together(signal, jobs)
    else for (const job of jobs) await job(signal)
    if (windows) {
      const arch = system!.slice('windows-'.length)
      const esbuild = join(folder, 'node_modules', '@esbuild', `win32-${arch}`)
      await mkdir(esbuild, { recursive: true })
      await rename(join(folder, 'node', 'bin', 'esbuild.exe'), join(esbuild, 'esbuild.exe'))
    }
    // Resolved through the archive's own links, so a missing piece is found here, not at first use.
    const esbuildPackage = windows ? system!.replace('windows', 'win32') : system!
    for (const path of [
      ['node_modules', '@earendil-works', 'pi-env', 'bin', `pi-env-${system}`].concat(
        windows ? 'pi-env.exe' : 'pi-env'
      ),
      ['node_modules', '@esbuild', esbuildPackage].concat(
        windows ? ['esbuild.exe'] : ['bin', 'esbuild']
      ),
    ])
      if (!(await stat(join(folder, ...path))).isFile()) throw new Error('incomplete Roam release')
  }

  async function publish(staging: string): Promise<void> {
    const old = join(root, `.old-${randomBytes(4).toString('hex')}`)
    let replaced = false
    try {
      await moveFolder(releaseRoot, old, 4)
      replaced = true
    } catch (error) {
      if (errorCode(error) !== 'ENOENT')
        throw new RoamRuntimeError('in_use', 'Roam is still running from its old files', {
          cause: error,
        })
    }
    try {
      await moveFolder(staging, releaseRoot, 20)
    } catch (error) {
      if (replaced) await moveFolder(old, releaseRoot, 20)
      throw error
    }
    await rm(old, { recursive: true, force: true }).catch(() => undefined)
  }

  /** What interrupted installs left. Each is a whole release, so they go before space is counted:
   * a few of them would fill the disk, and then no install could finish and remove them. */
  async function clearLeftovers(): Promise<void> {
    for (const name of await readdir(root))
      if (/^\.(?:new|old)-[0-9a-f]{8}$/.test(name))
        await rm(join(root, name), { recursive: true, force: true })
  }

  /** The downloads, and every build but this one and the newest before it. */
  async function tidy(): Promise<void> {
    await rm(downloads, { recursive: true, force: true })
    await clearLeftovers()
    const builds: string[] = []
    for (const name of await readdir(root)) {
      if (/^\d{12}-[a-z0-9-]+$/.test(name) && join(root, name) !== releaseRoot) builds.push(name)
    }
    for (const name of builds.toSorted().slice(0, -1))
      await rm(join(root, name), { recursive: true, force: true })
  }

  async function install(
    target: Platform,
    reinstall: boolean,
    signal: AbortSignal
  ): Promise<StagedRoamRelease> {
    phase('checking', 0)
    if (!reinstall) {
      const ready = await installed(target)
      if (ready) {
        // Also for a release that an earlier Adea installed.
        await applyRoamFixes(releaseRoot, fixes)
        // An install killed just after it was put in place, or a reinstall killed before it.
        await tidy().catch(() => undefined)
        return ready
      }
    }
    await mkdir(downloads, { recursive: true, mode: 0o700 })
    await clearLeftovers().catch(() => undefined)
    if ((await free(root)) < UNPACKED_BYTES + totalBytes)
      throw new RoamRuntimeError('disk_full', 'not enough disk space for Roam')
    await downloadAll(signal)

    unpacked.clear()
    phase('unpacking', 0)
    const staging = join(root, `.new-${randomBytes(4).toString('hex')}`)
    try {
      await assemble(target, staging, signal)
      await applyRoamFixes(staging, fixes)
      phase('verifying', totalBytes)
      const release = await staged(staging)
      try {
        await probeRoamRelease(
          { ...release, platform: target, instanceRoot: join(root, '.probe') },
          run
        )
      } catch (error) {
        throw new RoamRuntimeError('verification_failed', 'the installed Roam did not answer', {
          cause: error,
        })
      }
      const files: Record<string, string> = {}
      for (const file of entryFiles(target))
        files[file] = await sha256File(join(staging, ...file.split('/')))
      const record: InstallRecord = { build: pin.build, system: system!, pinSha256, files }
      await writeFile(join(staging, RECORD), `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      })
      signal.throwIfAborted()
      await publish(staging)
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    const ready = await installed(target)
    if (!ready)
      throw new RoamRuntimeError('verification_failed', 'the installed Roam did not verify')
    await tidy().catch(() => undefined)
    return ready
  }

  return {
    status: (): RoamRuntimeStatus => status,

    /** The verified release, installed first when needed. `reinstall` replaces a release that
     * verifies but does not start; stop Roam before asking for it. */
    ensure(input: Readonly<{ reinstall?: boolean }> = {}): Promise<StagedRoamRelease> {
      if (active) return active.task
      if (!platform || !system)
        return Promise.reject(
          new RoamRuntimeError('unsupported', 'Roam has no build for this system')
        )
      const abort = new AbortController()
      const task = install(platform, input.reinstall === true, abort.signal).then(
        (release) => {
          active = undefined
          status = { state: 'ready', build: pin.build, totalBytes }
          return release
        },
        (error: unknown) => {
          active = undefined
          const known = failure(error, abort.signal)
          status = { state: 'failed', build: pin.build, code: known.code, totalBytes }
          throw known
        }
      )
      active = { task, abort }
      return task
    },

    /** Stops a running install. What was downloaded stays for the next attempt. */
    cancel(): void {
      active?.abort.abort()
    },
  }
}
