// Locates the pinned Herdr Core binary. A packaged app carries it at
// `Resources/app/herdr-core` (shell/electrobun.config.ts copies the staged
// directory there); a checkout run uses the directory the build stages. The
// binary is trusted only when its digest equals the one recorded when it was
// staged from the pinned, checksum-verified release archive.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { CoreError } from './connection'
import pin from './pin.json' with { type: 'json' }

export const PINNED_CORE_VERSION: string = pin.version

type StagedRecord = Readonly<{ version: string; target: string; binarySha256: string }>

function binaryName(): string {
  return process.platform === 'win32' ? 'herdr-core.exe' : 'herdr-core'
}

/** Candidate directories, packaged first. `entryDir` is the main process's directory. */
function candidates(entryDir: string): readonly string[] {
  return [join(entryDir, '..', 'herdr-core'), join(entryDir, '..', '..', 'build', 'herdr-core')]
}

export function resolveCoreBinary(entryDir: string): string {
  for (const directory of candidates(entryDir)) {
    const binary = join(directory, binaryName())
    const recordPath = join(directory, 'herdr-core.json')
    if (!existsSync(binary) || !existsSync(recordPath)) continue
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
    const actual = createHash('sha256').update(readFileSync(binary)).digest('hex')
    if (actual !== record.binarySha256)
      throw new CoreError('incompatible', 'the Herdr Core binary does not match its staged digest')
    return binary
  }
  throw new CoreError(
    'binary_missing',
    'Herdr Core is not bundled with this build; run the desktop shell build to stage it'
  )
}
