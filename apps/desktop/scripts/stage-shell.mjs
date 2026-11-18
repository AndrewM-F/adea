// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readCorePin, stageHerdrCore } from './herdr-core.mjs'
import { stageManagedPiBundle } from './stage-managed-pi.mjs'

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const shellRoot = join(desktopRoot, 'shell')

export async function stageShellBuildInputs(env = process.env) {
  // Herdr Core, the app's only terminal backend: the pinned release for the
  // build's platform, checksum-verified and staged for the copy stage.
  await stageHerdrCore({
    pin: readCorePin(shellRoot),
    target: env.ADEA_CORE_TARGET || undefined,
    directory: join(shellRoot, 'build', 'herdr-core'),
  })
  // The framework's post-exit update helper (run by shell/src/bun/index.ts).
  mkdirSync(join(shellRoot, 'build'), { recursive: true })
  copyFileSync(
    createRequire(join(desktopRoot, 'package.json')).resolve(
      '@adea-ai/app-framework/update-helper.js'
    ),
    join(shellRoot, 'build', 'update-helper.js')
  )
  await stageManagedPiBundle({
    shellRoot,
    target: env.ADEA_CORE_TARGET || undefined,
  })
  await stagePiHostBundle()
  stageDictationHelper(env)
}

/**
 * Builds `adea-voice-helper` from an adea-ai/misc/voice checkout when one is provided.
 *
 * The package's `scripts/package-helper.sh` produces a binary with the helper's bundle
 * identity (microphone/speech usage text) linked into `__TEXT,__info_plist` and an ad-hoc
 * signature; this stage only places it where the shell looks for it. Returns whether a
 * helper was staged.
 */
export function stageVoicePackageHelper(
  env = process.env,
  run = spawnSync,
  directory = join(shellRoot, 'build', 'dictation-helper'),
  platform = process.platform
) {
  const packageRoot = env.ADEA_VOICE_PACKAGE
  if (!packageRoot || platform !== 'darwin') return false
  const script = join(packageRoot, 'scripts', 'package-helper.sh')
  if (!existsSync(script)) {
    console.warn(`dictation helper: no packaging script at ${script}; using the built-in helper`)
    return false
  }
  const staged = run('sh', [script, directory], { encoding: 'utf8' })
  const output = join(directory, 'adea-voice-helper')
  if (staged.status !== 0 || !existsSync(output)) {
    console.warn(
      `dictation helper: the voice package did not build (${(staged.stderr || staged.error || '').toString().trim()}); using the built-in helper`
    )
    return false
  }
  // The shell looks for `adea-dictate`: keep one filename across both helpers.
  copyFileSync(output, join(directory, 'adea-dictate'))
  rmSync(output, { force: true })
  return true
}

/**
 * Composer dictation's helper (shell/native/dictation, run by shell/src/dictation.ts): compiled with
 * the Mac's own Swift toolchain and signed ad hoc, with its Info.plist (the microphone and speech
 * usage text) embedded in the binary. Only a macOS build host can compile it; anywhere else, or
 * without a Swift toolchain, the directory is left empty and the shipped app offers no dictation
 * (the shell reports it unavailable). Returns whether a helper was staged.
 */
export function stageDictationHelper(
  env = process.env,
  run = spawnSync,
  platform = process.platform
) {
  const directory = join(shellRoot, 'build', 'dictation-helper')
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  const crossTarget = env.ADEA_CORE_TARGET && !env.ADEA_CORE_TARGET.startsWith('macos-')
  if (platform !== 'darwin' || crossTarget) return false

  // The Apple-native helper (adea-ai/misc/voice) when its checkout is available: it speaks
  // the superset protocol (partials, capabilities, model assets) through the same binary
  // name. `ADEA_VOICE_PACKAGE` points at the checkout; without it — or if its packaging
  // fails — the single-file helper below is built instead, so a build never loses dictation
  // to a missing optional checkout.
  if (stageVoicePackageHelper(env, run, directory, platform)) return true
  const source = join(shellRoot, 'native', 'dictation')
  const output = join(directory, 'adea-dictate')
  const compile = run(
    'swiftc',
    [
      '-O',
      '-swift-version',
      '5',
      join(source, 'main.swift'),
      '-o',
      output,
      '-Xlinker',
      '-sectcreate',
      '-Xlinker',
      '__TEXT',
      '-Xlinker',
      '__info_plist',
      '-Xlinker',
      join(source, 'Info.plist'),
    ],
    { encoding: 'utf8' }
  )
  if (compile.status !== 0) {
    rmSync(output, { force: true })
    console.warn(
      `dictation helper not built: ${(compile.stderr || compile.error || '').toString().trim()}`
    )
    return false
  }
  const sign = run(
    'codesign',
    ['--force', '--sign', '-', '--identifier', 'dev.adea.desktop.dictation', output],
    {
      encoding: 'utf8',
    }
  )
  if (sign.status !== 0) {
    rmSync(output, { force: true })
    console.warn(
      `dictation helper not signed: ${(sign.stderr || sign.error || '').toString().trim()}`
    )
    return false
  }
  return true
}

const PI_HOST_RELEASES = 'https://adea.dev/releases/control-plane'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * Stages the device Pi host the shell pins (shell/src/pi-device/pi-host-pin.json) into
 * build/pi-host: the release asset, kept only when its sha256 is the pinned one. Unpinned, the
 * directory is left empty and the app runs no Pi host. A cached file at the pin is reused.
 */
export async function stagePiHostBundle({
  pin = JSON.parse(readFileSync(join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'), 'utf8')),
  directory = join(shellRoot, 'build', 'pi-host'),
  fetchImpl = fetch,
} = {}) {
  const target = join(directory, 'pi-host.js')
  mkdirSync(directory, { recursive: true })
  if (!pin?.release || !pin.sha256) {
    rmSync(target, { force: true })
    return undefined
  }
  if (!/^workspace-v\d+\.\d+\.\d+$/.test(pin.release) || !/^[0-9a-f]{64}$/.test(pin.sha256))
    throw new Error('The pi-host pin is malformed')
  if (existsSync(target) && digest(readFileSync(target)) === pin.sha256) return target
  rmSync(target, { force: true })
  const response = await fetchImpl(`${PI_HOST_RELEASES}/${pin.release}/pi-host.js`)
  if (!response.ok) throw new Error(`The pi-host bundle download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (digest(bytes) !== pin.sha256)
    throw new Error(`The pi-host bundle from ${pin.release} does not match its pinned sha256`)
  writeFileSync(target, bytes)
  return target
}
