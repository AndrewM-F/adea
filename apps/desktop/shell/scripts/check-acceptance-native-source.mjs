// Read-only provenance gate for the acceptance-only native patch. This does not
// run a native build or apply the patch; the package/embedding route remains open.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Electrobun v2.0.5, the version apps/desktop/shell/package.json pins.
export const UPSTREAM_COMMIT = 'd06abc9edf0b4e55116129cabbfe17bf89e11791'
export const INPUTS = Object.freeze({
  'package/src/native/macos/nativeWrapper.mm':
    '81e2067cb5cd762f251f445d6c047a2bd14133e3e8d19419fcfe53127ff89c08',
  'package/src/core/main.zig': '432e75da5da02d4050aefb122a3d5a5d2b065cef052da38cf7245b0c2d316d8f',
  'package/build.ts': '192f5d8e2677e652a3f3fd699f6c8c6f256a21db69ca25c7f48ad6bbd62e0d5d',
  'package/src/native/macos/cef_process_helper_mac.cc':
    'b7e7704e41fab57f09c111b42815c70fb4620c5064aa2ef3c58d90642717c2ba',
  'package/src/native/linux/cef_process_helper_linux.cpp':
    'f71d78b51da00a5236b922c5d60708ba077857e2d3e4f6230afaae10cf21ccea',
  'package/src/native/win/cef_process_helper_win.cpp':
    '50fb1b1126349e4f74dda1266fa039d16a6adfc93ce692ed1a2dd26896dc3366',
  'package/src/native/linux/nativeWrapper.cpp':
    'e72cb614165a33514f4798e4703c28a6e2341ba4d36254554f0ba5f1e656ffa4',
})

// Every CEF render-process OnContextCreated that installs a JS bridge must return
// early for a subframe, so a cross-origin iframe never gets a bridge (#1834).
export const BRIDGE_HOOK_FILES = Object.freeze([
  'package/src/native/macos/cef_process_helper_mac.cc',
  'package/src/native/linux/cef_process_helper_linux.cpp',
  'package/src/native/win/cef_process_helper_win.cpp',
  'package/src/native/linux/nativeWrapper.cpp',
])
const SUBFRAME_GUARD = /if \(!frame->IsMain\(\)\) \{\s*return;\s*\}/
const BRIDGE_INSTALL =
  /->SetValue\(\s*"(?:__electrobun\w*Bridge|hostBridge|bunBridge|internalBridge)"/

export function assertBridgesInstalledOnlyForMainFrame(patchedText, name) {
  const hooks = [...patchedText.matchAll(/\bOnContextCreated\(/g)]
  if (hooks.length !== 1) throw new Error(`expected exactly one OnContextCreated in ${name}`)
  const start = hooks[0].index
  if (BRIDGE_INSTALL.test(patchedText.slice(0, start)))
    throw new Error(`bridge install outside OnContextCreated in ${name}`)
  const body = patchedText.slice(start)
  const install = body.search(BRIDGE_INSTALL)
  if (install < 0) throw new Error(`no bridge install found after OnContextCreated in ${name}`)
  const guard = body.search(SUBFRAME_GUARD)
  if (guard < 0 || guard > install)
    throw new Error(`bridge install without a frame->IsMain() guard in ${name}`)
  const enter = body.search(/->Enter\(\)/)
  if (enter >= 0 && guard > enter) throw new Error(`frame->IsMain() guard after Enter() in ${name}`)
}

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
  // No other native source may install a bridge global (a different hook).
  const sites = git(
    'grep',
    '-lE',
    'SetValue\\(\\s*"(__electrobun[A-Za-z]*Bridge|hostBridge|bunBridge|internalBridge)"',
    'HEAD',
    '--',
    'package/src'
  )
    .split('\n')
    .map((line) => line.replace(/^HEAD:/, ''))
    .filter(Boolean)
    .toSorted()
  if (JSON.stringify(sites) !== JSON.stringify(BRIDGE_HOOK_FILES.toSorted()))
    throw new Error(`unexpected bridge install sites: ${sites.join(', ')}`)
  // Apply the patch to scratch copies of the bridge files (the checkout is never
  // written) and check the patched text.
  const scratch = mkdtempSync(join(tmpdir(), 'adea-bridge-check-'))
  try {
    for (const name of BRIDGE_HOOK_FILES) {
      mkdirSync(dirname(join(scratch, name)), { recursive: true })
      copyFileSync(join(root, name), join(scratch, name))
    }
    execFileSync(
      'git',
      [
        'apply',
        '--unidiff-zero',
        ...BRIDGE_HOOK_FILES.map((name) => `--include=${name}`),
        resolve(patchPath),
      ],
      { cwd: scratch }
    )
    for (const name of BRIDGE_HOOK_FILES)
      assertBridgesInstalledOnlyForMainFrame(readFileSync(join(scratch, name), 'utf8'), name)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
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
    '../patches/electrobun-2.0.5-acceptance-native.patch'
  )
  console.log(JSON.stringify(checkPinnedNativeSource(process.argv[2], patch)))
}
