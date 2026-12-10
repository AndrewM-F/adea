// Read-only provenance gate for the acceptance-only native patch. This does not
// run a native build or apply the patch; the package/embedding route remains open.
// The CEF main-frame bridge guard is the framework's
// (electrobun-cef-main-frame-bridges.patch, applied to the CEF helpers it builds),
// so this patch and gate cover only the ADEA_ISOLATED_ACCEPTANCE native code.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Electrobun v2.0.5, the version apps/desktop/shell/package.json pins.
export const UPSTREAM_COMMIT = 'd06abc9edf0b4e55116129cabbfe17bf89e11791'
export const INPUTS: Readonly<Record<string, string>> = Object.freeze({
  'package/src/native/macos/nativeWrapper.mm':
    '81e2067cb5cd762f251f445d6c047a2bd14133e3e8d19419fcfe53127ff89c08',
  'package/src/core/main.zig': '432e75da5da02d4050aefb122a3d5a5d2b065cef052da38cf7245b0c2d316d8f',
  'package/build.ts': '192f5d8e2677e652a3f3fd699f6c8c6f256a21db69ca25c7f48ad6bbd62e0d5d',
})

export function assertPinnedNativeInputs(
  commit: string,
  dirty: string,
  hashes: Readonly<Record<string, string>>
): void {
  if (commit !== UPSTREAM_COMMIT) throw new Error('wrong Electrobun source commit')
  if (dirty !== '') throw new Error('Electrobun source checkout must be clean')
  for (const [path, expected] of Object.entries(INPUTS)) {
    if (hashes[path] !== expected) throw new Error(`Electrobun source digest mismatch: ${path}`)
  }
}

/** What the gate proved about a pinned checkout: its commit, its input digests and the patch's. */
export type PinnedNativeSource = {
  commit: string
  hashes: Record<string, string>
  patchSha256: string
}

export function checkPinnedNativeSource(sourceRoot: string, patchPath: string): PinnedNativeSource {
  const root = resolve(sourceRoot)
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const hashes = Object.fromEntries(
    Object.keys(INPUTS).map((path) => [
      path,
      createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex'),
    ])
  )
  assertPinnedNativeInputs(git('rev-parse', 'HEAD'), git('status', '--porcelain=v1'), hashes)
  git('apply', '--unidiff-zero', '--check', resolve(patchPath))
  return {
    commit: UPSTREAM_COMMIT,
    hashes,
    patchSha256: createHash('sha256').update(readFileSync(patchPath)).digest('hex'),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3)
    throw new Error('usage: node check-acceptance-native-source.ts <pinned-source-checkout>')
  const patch = join(
    dirname(fileURLToPath(import.meta.url)),
    '../patches/electrobun-2.0.5-acceptance-native.patch'
  )
  console.log(JSON.stringify(checkPinnedNativeSource(process.argv[2], patch)))
}
