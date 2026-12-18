// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  stageAppVoiceHelpers,
  type StageAppVoiceOptions,
  type StageAppVoiceResult,
} from '@adea-ai/app-framework/voice-build'

import { hostedIntelVoiceRoot } from './hosted-intel-voice-root.mjs'
import { coreTarget, readCorePin, stageHerdrCore } from './herdr-core.ts'
import { readSandboxToolsPin, stageSandboxTools, stageSrtWin } from './sandbox-tools.ts'
import { stageVoicePackageHelper as stageVoicePackage, type VoiceRun } from './voice-package.ts'

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const shellRoot = join(desktopRoot, 'shell')

// A development build can package a helper from a voice checkout; release staging below stays
// lock-only. The implementation lives beside this file so the release path carries no such fallback.
export function stageVoicePackageHelper(
  env: Readonly<Record<string, string | undefined>> = process.env,
  run: VoiceRun = spawnSync,
  directory: string = join(shellRoot, 'build', 'dictation-helper'),
  platform: string = process.platform
): boolean {
  return stageVoicePackage(env, run, directory, platform)
}

export async function stageShellBuildInputs(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<void> {
  // Herdr Core, the app's only terminal backend: the pinned release for the
  // build's platform, checksum-verified and staged for the copy stage.
  await stageHerdrCore({
    pin: readCorePin(shellRoot),
    target: env.ADEA_CORE_TARGET || undefined,
    directory: join(shellRoot, 'build', 'herdr-core'),
  })
  // Linux: static bwrap, socat and rg for the OS sandbox around downloaded apps' background
  // processes, from the archive the release build makes (scripts/sandbox-tools.ts). The app prefers
  // the system's own bwrap, which Ubuntu's AppArmor policy allows, and falls back to these. A build
  // without a usable archive ships without them.
  const sandboxTools = join(shellRoot, 'build', 'sandbox-tools')
  try {
    stageSandboxTools({
      pin: readSandboxToolsPin(shellRoot),
      target: env.ADEA_CORE_TARGET || coreTarget(),
      directory: sandboxTools,
      archive: env.ADEA_SANDBOX_TOOLS_ARCHIVE || undefined,
    })
  } catch (error) {
    console.warn(`sandbox tools: not bundled (${(error as Error).message})`)
    rmSync(sandboxTools, { recursive: true, force: true })
    mkdirSync(sandboxTools, { recursive: true })
  }
  // Windows: the sandbox runtime's srt-win.exe, which runs those processes as a separate account
  // once the owner sets it up (App Library). Without it they run unsandboxed, as before.
  const target = env.ADEA_CORE_TARGET || coreTarget()
  try {
    stageSrtWin({
      target,
      directory: sandboxTools,
      runtimeRoot: dirname(
        createRequire(join(desktopRoot, 'package.json')).resolve(
          '@anthropic-ai/sandbox-runtime/package.json'
        )
      ),
    })
  } catch (error) {
    console.warn(`srt-win: not bundled (${(error as Error).message})`)
  }
  // The framework's post-exit update helper (run by shell/src/bun/index.ts).
  mkdirSync(join(shellRoot, 'build'), { recursive: true })
  copyFileSync(
    createRequire(join(desktopRoot, 'package.json')).resolve(
      '@adea-ai/app-framework/update-helper.js'
    ),
    join(shellRoot, 'build', 'update-helper.js')
  )
  await stagePiHostBundle()
  await stageVoiceHelpers(env)
}

/**
 * Dictation and read aloud: the Voice helpers this app pins in `voice-helpers.lock.json`
 * (version, archive sha256, executable sha256), staged into build/voice-helpers for the copy stage.
 * A release build (`ADEA_DESKTOP_RELEASE_BUILD=true`) stages from the lock or fails; a development
 * build that cannot (offline, a pin not yet released) stages nothing and records why, so the shell
 * reports voice as unavailable with that reason. `ADEA_VOICE_HELPER_DIR` points a development build
 * at helpers packaged from a voice checkout (`scripts/package-release-helpers.sh`); a release
 * refuses it. Nothing here compiles speech code.
 */
export async function stageVoiceHelpers(
  env: Readonly<Record<string, string | undefined>> = process.env,
  stage: (options: StageAppVoiceOptions) => Promise<StageAppVoiceResult> = stageAppVoiceHelpers
): Promise<StageAppVoiceResult> {
  const crossTarget = env.ADEA_CORE_TARGET && !env.ADEA_CORE_TARGET.startsWith('macos-')
  const outDir = join(shellRoot, 'build', 'voice-helpers')
  if (crossTarget) {
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    return { status: 'skipped', reason: `no voice helpers for ${env.ADEA_CORE_TARGET}` }
  }
  const intel = hostedIntelVoiceRoot(env)
  const result = await stage({
    appRoot: intel ?? desktopRoot,
    outDir,
    mode: env.ADEA_DESKTOP_RELEASE_BUILD === 'true' ? 'release' : 'development',
    cacheDir: intel ? join(intel, 'cache') : join(desktopRoot, '.cache', 'voice-helpers'),
    env,
    log: (message: string) => console.log(`voice helpers: ${message}`),
  })
  // The copy stage needs the directory even when nothing was staged.
  mkdirSync(outDir, { recursive: true })
  return result
}

const PI_HOST_RELEASES = 'https://adea.dev/releases/control-plane'
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** The checked-in Pi host pin: the release asset to fetch and its sha256, or empty while unpinned. */
export type PiHostBundlePin = {
  release?: string | null | undefined
  sha256?: string | null | undefined
}

export type StagePiHostBundleOptions = {
  pin?: PiHostBundlePin | null
  directory?: string
  fetchImpl?: (url: string) => Promise<Response>
}

/**
 * Stages the device Pi host the shell pins (shell/src/pi-device/pi-host-pin.json) into
 * build/pi-host: the release asset, kept only when its sha256 is the pinned one. Unpinned, the
 * directory is left empty and the app runs no Pi host. A cached file at the pin is reused.
 */
export async function stagePiHostBundle({
  pin = JSON.parse(
    readFileSync(join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'), 'utf8')
  ) as PiHostBundlePin,
  directory = join(shellRoot, 'build', 'pi-host'),
  fetchImpl = fetch,
}: StagePiHostBundleOptions = {}): Promise<string | undefined> {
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
