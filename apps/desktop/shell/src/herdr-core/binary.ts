// Locates the pinned Herdr Core binary. A packaged app carries it at
// `Resources/app/herdr-core` (shell/electrobun.config.ts copies the staged
// directory there); a checkout run uses the directory the build stages. The
// binary is trusted only when its digest equals the one recorded when it was
// staged from the pinned, checksum-verified release archive.
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { machoCodeDigest } from '../../../scripts/macho-code-digest.ts'
import { CoreError } from './connection'
import pin from './pin.json' with { type: 'json' }

export const PINNED_CORE_VERSION: string = pin.version

type StagedRecord = Readonly<{
  version: string
  target: string
  binarySha256: string
  /** macOS: the binary's digest without its code signature, since the app build signs it again. */
  machoCodeSha256?: string
  /** Files staged beside the binary that run with it, by relative path. */
  files: Readonly<Record<string, string>>
}>

function binaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'herdr-core.exe' : 'herdr-core'
}

// Digests by path and kind, with the file identity they were taken at. Each Core open (every
// reconnect, every backoff attempt) and every CLI call verifies the staged binary and its
// companions; hashing tens of megabytes on the event loop each time is redone only when the file
// may have changed. Any write or attribute change moves ctime, which no process can set back.
const digests = new Map<string, Readonly<{ identity: string; digest: string | undefined }>>()

function fileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function rememberedDigest<Digest extends string | undefined>(
  path: string,
  kind: string,
  compute: (bytes: Buffer) => Digest
): Digest {
  const key = `${kind}\0${path}`
  const identity = fileIdentity(path)
  const known = digests.get(key)
  if (known?.identity === identity) return known.digest as Digest
  const digest = compute(readFileSync(path))
  // Only kept when the file did not change while it was read.
  if (fileIdentity(path) === identity) digests.set(key, { identity, digest })
  else digests.delete(key)
  return digest
}

const sha256 = (path: string) =>
  rememberedDigest(path, 'sha256', (bytes) => createHash('sha256').update(bytes).digest('hex'))

/** Candidate directories, packaged first. `entryDir` is the main process's directory. */
function candidates(entryDir: string): readonly string[] {
  return [join(entryDir, '..', 'herdr-core'), join(entryDir, '..', '..', 'build', 'herdr-core')]
}

/**
 * The staged Core in `directory`, if there is one: its path once the record, the pinned version, the
 * binary's digest and the digest of every recorded companion file all agree. Undefined when nothing
 * is staged there.
 */
export function verifyStagedCore(
  directory: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const binary = join(directory, binaryName(platform))
  const recordPath = join(directory, 'herdr-core.json')
  if (!existsSync(binary) || !existsSync(recordPath)) return undefined
  let record: StagedRecord
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8')) as StagedRecord
  } catch {
    throw new CoreError('binary_missing', 'the staged Herdr Core record is unreadable')
  }
  if (record.version !== PINNED_CORE_VERSION)
    throw new CoreError(
      'incompatible',
      `the staged Herdr Core is ${record.version}; ADEA pins ${PINNED_CORE_VERSION}`
    )
  if (typeof record.files !== 'object' || record.files === null)
    throw new CoreError(
      'incompatible',
      'the staged Herdr Core record predates companion digests; restage it'
    )
  if (sha256(binary) !== record.binarySha256) {
    // The packaged macOS app carries the binary signed again, so only its code is compared.
    const code =
      platform === 'darwin' && typeof record.machoCodeSha256 === 'string'
        ? rememberedDigest(binary, 'macho-code', (bytes) => machoCodeDigest(bytes))
        : undefined
    if (code === undefined || code !== record.machoCodeSha256)
      throw new CoreError('incompatible', 'the Herdr Core binary does not match its staged digest')
  }
  for (const [name, expected] of Object.entries(record.files)) {
    const path = join(directory, ...name.split('/'))
    if (!existsSync(path) || sha256(path) !== expected)
      throw new CoreError(
        'incompatible',
        `the Herdr Core file ${name} does not match its staged digest`
      )
  }
  return binary
}

/**
 * Removes the copies another build ran. Windows refuses to rename a folder that holds a running
 * program, so the copy of a Core that still has terminals stays whole.
 */
function removeOtherCopies(root: string, name: string): void {
  for (const other of readdirSync(root)) {
    if (other === name) continue
    const retired = other.startsWith('retired-') ? other : `retired-${other}`
    try {
      if (retired !== other) renameSync(join(root, other), join(root, retired))
      rmSync(join(root, retired), { recursive: true, force: true })
    } catch {}
  }
}

/**
 * The same Core in a folder of its own below `root`. Windows can't replace the file of a running
 * program, and Core outlives the app: from the developer app's build folder it would stop the next
 * build (adea#521). The copy is used only when its record is the staged one and its digests agree.
 */
export function coreCopy(
  binary: string,
  root: string,
  platform: NodeJS.Platform = process.platform
): string {
  const staged = dirname(binary)
  const record = readFileSync(join(staged, 'herdr-core.json'), 'utf8')
  const name = createHash('sha256').update(record).digest('hex').slice(0, 16)
  const directory = join(root, name)
  const intact = () => {
    try {
      const copy = verifyStagedCore(directory, platform)
      return copy && readFileSync(join(directory, 'herdr-core.json'), 'utf8') === record
        ? copy
        : undefined
    } catch {
      return undefined
    }
  }
  const known = intact()
  if (known) return known
  mkdirSync(root, { recursive: true })
  removeOtherCopies(root, name)
  const made = mkdtempSync(join(root, 'retired-'))
  try {
    cpSync(staged, made, { recursive: true })
    rmSync(directory, { recursive: true, force: true })
    renameSync(made, directory)
  } finally {
    rmSync(made, { recursive: true, force: true })
  }
  const copy = intact()
  if (copy) return copy
  throw new CoreError('incompatible', 'the copy of Herdr Core does not match the staged one')
}

export function resolveCoreBinary(entryDir: string, bundledDir?: string): string {
  const directories = bundledDir ? [bundledDir, ...candidates(entryDir)] : candidates(entryDir)
  for (const directory of directories) {
    const binary = verifyStagedCore(directory)
    if (binary) return binary
  }
  throw new CoreError(
    'binary_missing',
    'Herdr Core is not bundled with this build; run the desktop shell build to stage it'
  )
}
