// Stages the pinned Herdr Core binary (shell/src/herdr-core/pin.json) for a
// platform target: the release archive is downloaded from the pinned release,
// kept only when its sha256 is the pinned one, and unpacked beside a record of
// the binary's own digest. The shell build copies the directory into the app;
// tests and development runs resolve the same directory.
import { spawnSync } from 'node:child_process'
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

import { machoCodeDigest } from './macho-code-digest.ts'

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
  return process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
}

/** sha256 of every staged file but the binary and the record, keyed by `/`-separated relative path. */
export function stagedCompanionDigests(
  directory: string,
  binaryName: string
): Record<string, string> {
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

/**
 * Stages the pinned core for `target` into `directory` and returns the binary's path.
 * A directory already holding the pinned version's binary (digest recorded at staging) is reused.
 */
export async function stageHerdrCore({
  pin,
  target = coreTarget(),
  directory,
  fetchImpl = fetch,
}: StageHerdrCoreOptions): Promise<string> {
  const archiveDigest = pin.targets[target]
  if (!/^\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{64}$/.test(archiveDigest ?? ''))
    throw new Error(`The Herdr Core pin is malformed for ${target}`)
  const binary = join(directory, coreBinaryName(target))
  const record = join(directory, 'herdr-core.json')
  if (existsSync(binary) && existsSync(record)) {
    const staged = JSON.parse(readFileSync(record, 'utf8')) as StagedHerdrCoreRecord
    if (
      staged.version === pin.version &&
      staged.target === target &&
      staged.archiveSha256 === archiveDigest &&
      digest(readFileSync(binary)) === staged.binarySha256 &&
      JSON.stringify(staged.files) ===
        JSON.stringify(stagedCompanionDigests(directory, coreBinaryName(target)))
    )
      return binary
  }
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  const extension = target.startsWith('windows') ? 'zip' : 'tar.gz'
  const response = await fetchImpl(
    `${pin.releases}/${pin.version}/herdr-core-${target}.${extension}`
  )
  if (!response.ok) throw new Error(`The Herdr Core download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (digest(archive) !== archiveDigest)
    throw new Error(`Herdr Core ${pin.version} (${target}) does not match its pinned sha256`)
  const scratch = mkdtempSync(join(tmpdir(), 'adea-herdr-core-'))
  try {
    const archivePath = join(scratch, `core.${extension}`)
    writeFileSync(archivePath, archive)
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
    const unpacked = unpackers.some(
      ([command, args]) => spawnSync(command, args, { stdio: 'ignore' }).status === 0
    )
    if (!unpacked) throw new Error('Unpacking the Herdr Core archive failed')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  if (!existsSync(binary))
    throw new Error(`The Herdr Core archive has no ${coreBinaryName(target)}`)
  chmodSync(binary, 0o755)
  writeFileSync(
    record,
    `${JSON.stringify(
      {
        version: pin.version,
        target,
        archiveSha256: archiveDigest,
        binarySha256: digest(readFileSync(binary)),
        // macOS: the app build signs the shipped copy again, so its file digest differs from the
        // one above. This digest leaves the signature out and is what the shipped copy must match.
        ...(target.startsWith('macos')
          ? { machoCodeSha256: machoCodeDigest(readFileSync(binary)) }
          : {}),
        // Files that ship beside the binary and run with it (the Windows console host).
        files: stagedCompanionDigests(directory, coreBinaryName(target)),
      },
      null,
      2
    )}\n`
  )
  return binary
}

export function readCorePin(shellRoot: string): HerdrCorePin {
  return JSON.parse(
    readFileSync(join(shellRoot, 'src', 'herdr-core', 'pin.json'), 'utf8')
  ) as HerdrCorePin
}
