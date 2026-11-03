// Locates the pinned Herdr Core binary. A packaged app carries it at
// `Resources/app/herdr-core` (shell/electrobun.config.ts copies the staged
// directory there); a checkout run uses the directory the build stages. The
// binary is trusted only when its digest equals the one recorded when it was
// staged from the pinned, checksum-verified release archive.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { machoCodeDigest } from '../../../scripts/macho-code-digest.mjs'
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

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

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
      `the staged Herdr Core is ${record.version}; Adea pins ${PINNED_CORE_VERSION}`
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
        ? machoCodeDigest(readFileSync(binary))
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

export function resolveCoreBinary(entryDir: string): string {
  for (const directory of candidates(entryDir)) {
    const binary = verifyStagedCore(directory)
    if (binary) return binary
  }
  throw new CoreError(
    'binary_missing',
    'Herdr Core is not bundled with this build; run the desktop shell build to stage it'
  )
}
