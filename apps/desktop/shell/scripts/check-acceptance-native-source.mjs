// Read-only provenance gate for the acceptance-only native patch. This does not
// run a native build or apply the patch; the package/embedding route remains open.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const UPSTREAM_COMMIT = '8d09d15db791f346e419efd452d6759750addb62'
export const INPUTS = Object.freeze({
  'package/src/native/macos/nativeWrapper.mm':
    'e8c443a7bba6c2a1f98359ec8c1983f91821a9c700f0d12a91697665a27a3a36',
  'package/src/core/main.zig': 'd54aca1e70780e1ffd6450e05fcd3f242cb755355227e6a6b4b1d32e8df51683',
  'package/build.ts': 'db6fb9b31732cb085032032d678631b36d3fed429958201e44afdb4e9af6f8dc',
})

export function assertPinnedNativeInputs(commit, dirty, hashes) {
  if (commit !== UPSTREAM_COMMIT) throw new Error('wrong Electrobun source commit')
  if (dirty !== '') throw new Error('Electrobun source checkout must be clean')
  for (const [path, expected] of Object.entries(INPUTS)) {
    if (hashes[path] !== expected) throw new Error(`Electrobun source digest mismatch: ${path}`)
  }
}

export function checkPinnedNativeSource(sourceRoot, patchPath) {
  const root = resolve(sourceRoot)
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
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
    throw new Error('usage: node check-acceptance-native-source.mjs <pinned-source-checkout>')
  const patch = join(
    dirname(fileURLToPath(import.meta.url)),
    '../patches/electrobun-2.0.1-acceptance-native.patch'
  )
  console.log(JSON.stringify(checkPinnedNativeSource(process.argv[2], patch)))
}
