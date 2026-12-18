// Finds bwrap, socat and rg for the Linux sidecar sandbox. The system's own copy comes first:
// Ubuntu 24.04's AppArmor policy lets only /usr/bin/bwrap create user namespaces, so a bundled bwrap
// would be refused there. The copies a Linux build ships (apps/desktop/scripts/sandbox-tools.ts,
// at `Resources/app/sandbox-tools`, or `shell/build/sandbox-tools` in a checkout) fill in what the
// system lacks, and only while each still matches the digest recorded when it was staged.
// Windows builds ship srt-win.exe there instead (`resolveSrtWin`), under the same digest check.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import pin from './sandbox-tools-pin.json' with { type: 'json' }

type SandboxToolName = 'bwrap' | 'socat' | 'rg'
export type SandboxTools = Readonly<Partial<Record<SandboxToolName, string>>>

const NAMES: readonly SandboxToolName[] = ['bwrap', 'socat', 'rg']

/** Candidate directories, packaged first. `entryDir` is the bundled main process's directory. */
function candidates(entryDir: string): readonly string[] {
  return [
    join(entryDir, '..', 'sandbox-tools'),
    join(entryDir, '..', '..', 'build', 'sandbox-tools'),
  ]
}

/**
 * The staged tools in `directory` that still match their recorded digests, at the pinned version.
 * @public The test-suite sandbox tools tests import this.
 */
export function verifiedBundledTools(
  directory: string,
  version: string | null | undefined = pin.version
): SandboxTools {
  const recordPath = join(directory, 'sandbox-tools.json')
  if (!version || !existsSync(recordPath)) return {}
  let record: { version?: unknown; files?: Record<string, unknown> }
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8')) as typeof record
  } catch {
    return {}
  }
  if (record.version !== version || typeof record.files !== 'object' || record.files === null)
    return {}
  const found: Partial<Record<SandboxToolName, string>> = {}
  for (const name of NAMES) {
    const path = join(directory, name)
    const expected = record.files[name]
    if (
      typeof expected === 'string' &&
      existsSync(path) &&
      createHash('sha256').update(readFileSync(path)).digest('hex') === expected
    )
      found[name] = path
  }
  return found
}

/** Each tool from the system first, then from the build's verified bundle. */
export function resolveSandboxTools(
  options: Readonly<{
    entryDir: string
    which?: (name: string) => string | null | undefined
    version?: string | null | undefined
  }>
): SandboxTools {
  const which = options.which ?? ((name: string) => Bun.which(name))
  let bundled: SandboxTools | undefined
  const fromBundle = (name: SandboxToolName): string | undefined => {
    bundled ??=
      candidates(options.entryDir)
        .map((directory) => verifiedBundledTools(directory, options.version ?? pin.version))
        .find((tools) => Object.keys(tools).length > 0) ?? {}
    return bundled[name]
  }
  const tools: Partial<Record<SandboxToolName, string>> = {}
  for (const name of NAMES) {
    const path = which(name) ?? fromBundle(name)
    if (path) tools[name] = path
  }
  return tools
}

/** The Windows sandbox broker a Windows build ships (apps/desktop/scripts/sandbox-tools.ts). */
const SRT_WIN = 'srt-win.exe'
const SRT_WIN_RECORD = 'srt-win.json'

/**
 * The shipped srt-win.exe while it still matches the digest recorded when the build staged it.
 * @public The test-suite sandbox tools tests import this.
 */
export function verifiedSrtWin(directory: string): string | undefined {
  const path = join(directory, SRT_WIN)
  const recordPath = join(directory, SRT_WIN_RECORD)
  if (!existsSync(path) || !existsSync(recordPath)) return undefined
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { sha256?: unknown }
    return typeof record.sha256 === 'string' &&
      createHash('sha256').update(readFileSync(path)).digest('hex') === record.sha256
      ? path
      : undefined
  } catch {
    return undefined
  }
}

/** Windows: the build's verified srt-win.exe, or undefined (sidecars then run unsandboxed). */
export function resolveSrtWin(options: Readonly<{ entryDir: string }>): string | undefined {
  for (const directory of candidates(options.entryDir)) {
    const path = verifiedSrtWin(directory)
    if (path) return path
  }
  return undefined
}
