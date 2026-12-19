// Stages the pinned Herdr Core binary (shell/src/herdr-core/pin.json) for a
// platform target: the release archive is downloaded from the pinned release,
// kept only when its sha256 is the pinned one, and unpacked beside a record of
// the binary's own digest. The shell build copies the directory into the app;
// tests and development runs resolve the same directory.
//
// The host module for apps/desktop/scripts/herdr-core.ts, whose IO runs on Effect.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { Effect } from 'effect'

import { machoCodeDigest } from '../../apps/desktop/scripts/macho-code-digest.ts'
import { hostCommandEffect } from '../tooling/host-command.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostSync,
} from '../tooling/host-effect.ts'
import { scopedHostResponse } from '../tooling/host-http.ts'

/** The checked-in pin: the release the binary is downloaded from and its per-target archive digest. */
export type HerdrCorePin = {
  version: string
  releases: string
  generation?: number
  targets: Record<string, string>
}

/** The record staged beside the binary: what it is and what each shipped file should hash to. */
type StagedHerdrCoreRecord = {
  version?: string | undefined
  target?: string | undefined
  archiveSha256?: string | undefined
  binarySha256?: string | undefined
  files?: Record<string, string> | undefined
}

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macos',
  linux: 'linux',
  win32: 'windows',
}
const ARCH_NAMES: Readonly<Record<string, string>> = { arm64: 'aarch64', x64: 'x86_64' }

/** The Herdr Core release target for a Node platform/arch pair. */
export function coreTarget(
  platform: string = process.platform,
  arch: string = process.arch
): string {
  const os = PLATFORM_NAMES[platform]
  const cpu = ARCH_NAMES[arch]
  if (!os || !cpu) throw new Error(`Herdr Core has no build for ${platform}/${arch}`)
  return `${os}-${cpu}`
}

/**
 * A temporary directory base short enough for Core's unix sockets (about 100 bytes on macOS, where
 * the default $TMPDIR alone is nearly that long).
 */
export function socketSafeTempBase(): string {
  return runHostSync(
    hostSync(() =>
      process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
    )
  )
}

function stagedCompanionDigestsEffect(
  directory: string,
  binaryName: string
): Effect.Effect<Record<string, string>, HostOperationFailure> {
  return hostSync(() => {
    const found: Record<string, string> = {}
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.isFile()) {
          const name = relative(directory, path).split(sep).join('/')
          if (name !== binaryName && name !== 'herdr-core.json')
            found[name] = digest(readFileSync(path))
        }
      }
    }
    walk(directory)
    // `Object.entries` builds the array, so sorting it in place is the same result as `toSorted`;
    // the root tsconfig's ES2022 library target has no `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)))
  })
}

/** sha256 of every staged file but the binary and the record, keyed by `/`-separated relative path. */
export function stagedCompanionDigests(
  directory: string,
  binaryName: string
): Record<string, string> {
  return runHostSync(stagedCompanionDigestsEffect(directory, binaryName))
}

export function coreBinaryName(target: string): string {
  return target.startsWith('windows') ? 'herdr-core.exe' : 'herdr-core'
}

export type StageHerdrCoreOptions = {
  pin: HerdrCorePin
  target?: string | undefined
  directory: string
  fetchImpl?: (url: string) => Promise<Response>
}

function stageHerdrCoreEffect({
  pin,
  target = coreTarget(),
  directory,
  fetchImpl = fetch,
}: StageHerdrCoreOptions): Effect.Effect<string, HostOperationFailure> {
  return Effect.gen(function* () {
    const archiveDigest = pin.targets[target]
    if (!/^\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{64}$/.test(archiveDigest ?? ''))
      return yield* fail(`The Herdr Core pin is malformed for ${target}`)
    const binaryName = coreBinaryName(target)
    const binary = join(directory, binaryName)
    const record = join(directory, 'herdr-core.json')
    if (
      (yield* hostSync(() => existsSync(binary))) &&
      (yield* hostSync(() => existsSync(record)))
    ) {
      const staged = JSON.parse(
        yield* hostSync(() => readFileSync(record, 'utf8'))
      ) as StagedHerdrCoreRecord
      const binaryBytes = yield* hostSync(() => readFileSync(binary))
      const companions = yield* stagedCompanionDigestsEffect(directory, binaryName)
      if (
        staged.version === pin.version &&
        staged.target === target &&
        staged.archiveSha256 === archiveDigest &&
        digest(binaryBytes) === staged.binarySha256 &&
        JSON.stringify(staged.files) === JSON.stringify(companions)
      )
        return binary
    }
    yield* hostSync(() => rmSync(directory, { recursive: true, force: true }))
    yield* hostSync(() => mkdirSync(directory, { recursive: true }))
    const extension = target.startsWith('windows') ? 'zip' : 'tar.gz'
    const url = `${pin.releases}/${pin.version}/herdr-core-${target}.${extension}`
    const archive = yield* Effect.scoped(
      Effect.gen(function* () {
        const { response } = yield* scopedHostResponse((signal) =>
          fetchImpl === fetch ? fetch(url, { signal }) : fetchImpl(url)
        )
        if (!response.ok) return yield* fail(`The Herdr Core download failed: ${response.status}`)
        return Buffer.from(yield* hostNative(() => response.arrayBuffer()))
      })
    )
    if (digest(archive) !== archiveDigest)
      return yield* fail(`Herdr Core ${pin.version} (${target}) does not match its pinned sha256`)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const scratch = yield* Effect.acquireRelease(
          hostSync(() => mkdtempSync(join(tmpdir(), 'adea-herdr-core-'))),
          (dir) => hostSync(() => rmSync(dir, { recursive: true, force: true })).pipe(Effect.ignore)
        )
        const archivePath = join(scratch, `core.${extension}`)
        yield* hostSync(() => writeFileSync(archivePath, archive))
        // Git Bash can put GNU tar ahead of Windows' ZIP-capable bsdtar. GNU tar
        // treats the colon in an absolute drive path as a remote archive.
        const tar =
          process.platform === 'win32' && extension === 'zip'
            ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
            : 'tar'
        // On other hosts, a tar without ZIP support can fall back to unzip.
        const unpackers: readonly (readonly [string, readonly string[]])[] =
          extension === 'zip'
            ? [
                [tar, ['-xf', archivePath, '-C', directory]],
                ['unzip', ['-q', '-o', archivePath, '-d', directory]],
              ]
            : [[tar, ['-xf', archivePath, '-C', directory]]]
        let unpacked = false
        for (const [command, args] of unpackers) {
          const ok = yield* hostCommandEffect(command, args, { capture: true }).pipe(
            Effect.map((result) => result.status === 0),
            Effect.orElseSucceed(() => false)
          )
          if (ok) {
            unpacked = true
            break
          }
        }
        if (!unpacked) return yield* fail('Unpacking the Herdr Core archive failed')
      })
    )
    if (!(yield* hostSync(() => existsSync(binary))))
      return yield* fail(`The Herdr Core archive has no ${binaryName}`)
    yield* hostSync(() => chmodSync(binary, 0o755))
    const stagedBytes = yield* hostSync(() => readFileSync(binary))
    const companions = yield* stagedCompanionDigestsEffect(directory, binaryName)
    yield* hostSync(() =>
      writeFileSync(
        record,
        `${JSON.stringify(
          {
            version: pin.version,
            target,
            archiveSha256: archiveDigest,
            binarySha256: digest(stagedBytes),
            // macOS: the app build signs the shipped copy again, so its file digest differs from the
            // one above. This digest leaves the signature out and is what the shipped copy must match.
            ...(target.startsWith('macos')
              ? { machoCodeSha256: machoCodeDigest(stagedBytes) }
              : {}),
            // Files that ship beside the binary and run with it (the Windows console host).
            files: companions,
          },
          null,
          2
        )}\n`
      )
    )
    return binary
  })
}

/**
 * Stages the pinned core for `target` into `directory` and returns the binary's path.
 * A directory already holding the pinned version's binary (digest recorded at staging) is reused.
 */
export function stageHerdrCore(options: StageHerdrCoreOptions): Promise<string> {
  return runHostEffect(stageHerdrCoreEffect(options))
}

export function readCorePin(shellRoot: string): HerdrCorePin {
  return runHostSync(
    hostSync(
      () =>
        JSON.parse(
          readFileSync(join(shellRoot, 'src', 'herdr-core', 'pin.json'), 'utf8')
        ) as HerdrCorePin
    )
  )
}
