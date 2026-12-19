// Stages the sandbox tools for the shell build. Linux: static bwrap, socat and rg, which the OS
// sandbox around downloaded apps' background processes needs. The Linux release build makes the
// archive from pinned sources (scripts/release/sandbox-tools/build.sh, run by
// scripts/release/build-hosted-desktop.sh) and names it in ADEA_SANDBOX_TOOLS_ARCHIVE. It is kept
// only when it is the version this app pins (shell/src/app-packages/sandbox-tools-pin.json) and
// every binary matches the archive's own SHA256SUMS, and is unpacked beside a record of each
// binary's digest. Without an archive the app uses the system's tools, or runs those processes not
// at all when they are missing. Windows: srt-win.exe from the sandbox runtime package
// (`stageSrtWin`). Other platforms get an empty directory.
//
// The host module for apps/desktop/scripts/sandbox-tools.ts, whose IO runs on Effect.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Effect } from 'effect'

import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** The checked-in pin: the tools version this app expects. */
export type SandboxToolsPin = { version?: string | null | undefined }

const SANDBOX_TOOL_NAMES = ['bwrap', 'socat', 'rg'] as const
const SANDBOX_TOOLS_RECORD = 'sandbox-tools.json'

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

export type StageSandboxToolsOptions = {
  pin: SandboxToolsPin
  /** A Herdr Core style target, such as `linux-x86_64`. */
  target: string
  directory: string
  /** The archive the release build made; nothing is staged without one. */
  archive?: string | undefined
}

/** The archive's name for a tools version and target. */
export function sandboxToolsArchive(version: string, target: string): string {
  return `adea-sandbox-tools-${version}-${target}.tar.gz`
}

function stageSandboxToolsEffect({
  pin,
  target,
  directory,
  archive,
}: StageSandboxToolsOptions): Effect.Effect<string | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!target.startsWith('linux-') || !archive) {
      yield* hostSync(() => rmSync(directory, { recursive: true, force: true }))
      yield* hostSync(() => mkdirSync(directory, { recursive: true }))
      return undefined
    }
    if (!pin.version || !/^\d+\.\d+\.\d+$/.test(pin.version))
      return yield* fail('The sandbox tools pin is malformed')
    if (basename(archive) !== sandboxToolsArchive(pin.version, target))
      return yield* fail(`${basename(archive)} is not sandbox tools ${pin.version} for ${target}`)
    const archiveDigest = digest(yield* hostSync(() => readFileSync(archive)))
    const record = join(directory, SANDBOX_TOOLS_RECORD)
    if (yield* hostSync(() => existsSync(record))) {
      const reused = yield* hostSync(() => {
        const staged = JSON.parse(readFileSync(record, 'utf8')) as {
          version?: string
          target?: string
          archiveSha256?: string
          files?: Record<string, string>
        }
        return (
          staged.version === pin.version &&
          staged.target === target &&
          staged.archiveSha256 === archiveDigest &&
          SANDBOX_TOOL_NAMES.every((name) => {
            const path = join(directory, name)
            return existsSync(path) && digest(readFileSync(path)) === staged.files?.[name]
          })
        )
      }).pipe(Effect.orElseSucceed(() => false))
      if (reused) return directory
    }
    yield* hostSync(() => rmSync(directory, { recursive: true, force: true }))
    yield* hostSync(() => mkdirSync(directory, { recursive: true }))
    const unpacked = yield* hostSync(() =>
      spawnSync('tar', ['-xzf', archive, '-C', directory], { stdio: 'ignore' })
    )
    if (unpacked.status !== 0) return yield* fail('Unpacking the sandbox tools archive failed')
    // The archive's own list must name each binary with the digest it has.
    const sums = new Map<string, string>()
    const sumsPath = join(directory, 'SHA256SUMS')
    if (yield* hostSync(() => existsSync(sumsPath))) {
      const sumsText = yield* hostSync(() => readFileSync(sumsPath, 'utf8'))
      for (const line of sumsText.split('\n')) {
        const match = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(line.trim())
        if (match) sums.set(match[2]!, match[1]!)
      }
    }
    const files: Record<string, string> = {}
    for (const name of SANDBOX_TOOL_NAMES) {
      const path = join(directory, name)
      if (!(yield* hostSync(() => existsSync(path))))
        return yield* fail(`The sandbox tools archive has no ${name}`)
      const fileDigest = digest(yield* hostSync(() => readFileSync(path)))
      if (sums.get(name) !== fileDigest)
        return yield* fail(`The sandbox tool ${name} does not match the archive's SHA256SUMS`)
      yield* hostSync(() => chmodSync(path, 0o755))
      files[name] = fileDigest
    }
    yield* hostSync(() =>
      writeFileSync(
        record,
        `${JSON.stringify({ version: pin.version, target, archiveSha256: archiveDigest, files }, null, 2)}\n`
      )
    )
    return directory
  })
}

/**
 * Stages `archive` for `target` into `directory` and returns the directory, or undefined when
 * nothing ships for the target. A directory already holding that archive's binaries (digests
 * recorded at staging) is reused.
 */
export function stageSandboxTools(options: StageSandboxToolsOptions): string | undefined {
  return runHostSync(stageSandboxToolsEffect(options))
}

export function readSandboxToolsPin(shellRoot: string): SandboxToolsPin {
  return runHostSync(
    hostSync(
      () =>
        JSON.parse(
          readFileSync(join(shellRoot, 'src', 'app-packages', 'sandbox-tools-pin.json'), 'utf8')
        ) as SandboxToolsPin
    )
  )
}

/** srt-win's folder in the sandbox runtime package for a Windows target. */
const SRT_WIN_ARCH: Readonly<Record<string, string>> = {
  'windows-x86_64': 'x64',
  'windows-aarch64': 'arm64',
}

function stageSrtWinEffect({
  target,
  directory,
  runtimeRoot,
}: Readonly<{
  target: string
  directory: string
  runtimeRoot: string
}>): Effect.Effect<string | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    const arch = SRT_WIN_ARCH[target]
    if (!arch) return undefined
    const source = join(runtimeRoot, 'vendor', 'srt-win', arch, 'srt-win.exe')
    if (!(yield* hostSync(() => existsSync(source))))
      return yield* fail(`The sandbox runtime has no srt-win.exe for ${target}`)
    yield* hostSync(() => mkdirSync(directory, { recursive: true }))
    const path = join(directory, 'srt-win.exe')
    const bytes = yield* hostSync(() => readFileSync(source))
    yield* hostSync(() => writeFileSync(path, bytes))
    yield* hostSync(() =>
      writeFileSync(
        join(directory, 'srt-win.json'),
        `${JSON.stringify({ target, sha256: digest(bytes) }, null, 2)}\n`
      )
    )
    return path
  })
}

/**
 * Windows: copies the sandbox runtime's srt-win.exe (the broker that runs downloaded apps'
 * background processes as the sandbox account) into `directory`, beside a record of its digest the
 * app checks before running it. `runtimeRoot` is the installed @anthropic-ai/sandbox-runtime
 * package. Other targets get nothing; returns the staged path.
 */
export function stageSrtWin(
  options: Readonly<{ target: string; directory: string; runtimeRoot: string }>
): string | undefined {
  return runHostSync(stageSrtWinEffect(options))
}
