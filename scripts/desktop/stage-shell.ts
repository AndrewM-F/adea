// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
//
// The host module for apps/desktop/scripts/stage-shell.ts, whose IO runs on Effect.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import {
  stageAppVoiceHelpers,
  type StageAppVoiceOptions,
  type StageAppVoiceResult,
} from '@adea-ai/app-framework/voice-build'

import { coreTarget, readCorePin, stageHerdrCore } from './herdr-core.ts'
import { hostedIntelVoiceRoot } from '../../apps/desktop/scripts/hosted-intel-voice-root.ts'
import { readSandboxToolsPin, stageSandboxTools, stageSrtWin } from './sandbox-tools.ts'
import { stageVoicePackageHelper as stageVoicePackage, type VoiceRun } from './voice-package.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'
import { scopedHostResponse } from '../tooling/host-http.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')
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

function stageShellBuildInputsEffect(
  env: Readonly<Record<string, string | undefined>>
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    // Herdr Core, the app's only terminal backend: the pinned release for the
    // build's platform, checksum-verified and staged for the copy stage.
    const corePin = yield* hostSync(() => readCorePin(shellRoot))
    yield* hostNative(() =>
      stageHerdrCore({
        pin: corePin,
        target: env.ADEA_CORE_TARGET || undefined,
        directory: join(shellRoot, 'build', 'herdr-core'),
      })
    )
    // Linux: static bwrap, socat and rg for the OS sandbox around downloaded apps' background
    // processes, from the archive the release build makes (scripts/sandbox-tools.ts). The app prefers
    // the system's own bwrap, which Ubuntu's AppArmor policy allows, and falls back to these. A build
    // without a usable archive ships without them.
    const sandboxTools = join(shellRoot, 'build', 'sandbox-tools')
    yield* hostSync(() =>
      stageSandboxTools({
        pin: readSandboxToolsPin(shellRoot),
        target: env.ADEA_CORE_TARGET || coreTarget(),
        directory: sandboxTools,
        archive: env.ADEA_SANDBOX_TOOLS_ARCHIVE || undefined,
      })
    ).pipe(
      Effect.catch((failure) =>
        Effect.gen(function* () {
          yield* Effect.sync(() =>
            console.warn(`sandbox tools: not bundled (${(failure.original as Error).message})`)
          )
          yield* hostSync(() => rmSync(sandboxTools, { recursive: true, force: true }))
          yield* hostSync(() => mkdirSync(sandboxTools, { recursive: true }))
        })
      )
    )
    // Windows: the sandbox runtime's srt-win.exe, which runs those processes as a separate account
    // once the owner sets it up (App Library). Without it they run unsandboxed, as before.
    const target = env.ADEA_CORE_TARGET || coreTarget()
    yield* hostSync(() =>
      stageSrtWin({
        target,
        directory: sandboxTools,
        runtimeRoot: dirname(
          createRequire(join(desktopRoot, 'package.json')).resolve(
            '@anthropic-ai/sandbox-runtime/package.json'
          )
        ),
      })
    ).pipe(
      Effect.catch((failure) =>
        Effect.sync(() =>
          console.warn(`srt-win: not bundled (${(failure.original as Error).message})`)
        )
      )
    )
    // The framework's post-exit update helper (run by shell/src/bun/index.ts).
    yield* hostSync(() => mkdirSync(join(shellRoot, 'build'), { recursive: true }))
    yield* hostSync(() =>
      copyFileSync(
        createRequire(join(desktopRoot, 'package.json')).resolve(
          '@adea-ai/app-framework/update-helper.js'
        ),
        join(shellRoot, 'build', 'update-helper.js')
      )
    )
    yield* stagePiHostBundleEffect({})
    yield* stageVoiceHelpersEffect(env, stageAppVoiceHelpers)
  })
}

export function stageShellBuildInputs(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<void> {
  return runHostEffect(stageShellBuildInputsEffect(env))
}

function stageVoiceHelpersEffect(
  env: Readonly<Record<string, string | undefined>>,
  stage: (options: StageAppVoiceOptions) => Promise<StageAppVoiceResult>
): Effect.Effect<StageAppVoiceResult, HostOperationFailure> {
  return Effect.gen(function* () {
    const crossTarget = env.ADEA_CORE_TARGET && !env.ADEA_CORE_TARGET.startsWith('macos-')
    const outDir = join(shellRoot, 'build', 'voice-helpers')
    if (crossTarget) {
      yield* hostSync(() => rmSync(outDir, { recursive: true, force: true }))
      yield* hostSync(() => mkdirSync(outDir, { recursive: true }))
      return { status: 'skipped', reason: `no voice helpers for ${env.ADEA_CORE_TARGET}` }
    }
    const intel = yield* hostSync(() => hostedIntelVoiceRoot(env))
    const result = yield* hostNative(() =>
      stage({
        appRoot: intel ?? desktopRoot,
        outDir,
        mode: env.ADEA_DESKTOP_RELEASE_BUILD === 'true' ? 'release' : 'development',
        cacheDir: intel ? join(intel, 'cache') : join(desktopRoot, '.cache', 'voice-helpers'),
        env,
        log: (message: string) => console.log(`voice helpers: ${message}`),
      })
    )
    // The copy stage needs the directory even when nothing was staged.
    yield* hostSync(() => mkdirSync(outDir, { recursive: true }))
    return result
  })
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
export function stageVoiceHelpers(
  env: Readonly<Record<string, string | undefined>> = process.env,
  stage: (options: StageAppVoiceOptions) => Promise<StageAppVoiceResult> = stageAppVoiceHelpers
): Promise<StageAppVoiceResult> {
  return runHostEffect(stageVoiceHelpersEffect(env, stage))
}

const PI_HOST_RELEASES = 'https://adea.dev/releases/control-plane'
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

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

function stagePiHostBundleEffect({
  pin,
  directory = join(shellRoot, 'build', 'pi-host'),
  fetchImpl = fetch,
}: StagePiHostBundleOptions): Effect.Effect<string | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    const resolvedPin =
      pin !== undefined
        ? pin
        : (JSON.parse(
            yield* hostSync(() =>
              readFileSync(join(shellRoot, 'src', 'pi-device', 'pi-host-pin.json'), 'utf8')
            )
          ) as PiHostBundlePin)
    const target = join(directory, 'pi-host.js')
    yield* hostSync(() => mkdirSync(directory, { recursive: true }))
    if (!resolvedPin?.release || !resolvedPin.sha256) {
      yield* hostSync(() => rmSync(target, { force: true }))
      return undefined
    }
    if (
      !/^workspace-v\d+\.\d+\.\d+$/.test(resolvedPin.release) ||
      !/^[0-9a-f]{64}$/.test(resolvedPin.sha256)
    )
      return yield* fail('The pi-host pin is malformed')
    if (
      (yield* hostSync(() => existsSync(target))) &&
      digest(yield* hostSync(() => readFileSync(target))) === resolvedPin.sha256
    )
      return target
    yield* hostSync(() => rmSync(target, { force: true }))
    const url = `${PI_HOST_RELEASES}/${resolvedPin.release}/pi-host.js`
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const { response } = yield* scopedHostResponse((signal) =>
          fetchImpl === fetch ? fetch(url, { signal }) : fetchImpl(url)
        )
        if (!response.ok)
          return yield* fail(`The pi-host bundle download failed: ${response.status}`)
        return Buffer.from(yield* hostNative(() => response.arrayBuffer()))
      })
    )
    if (digest(bytes) !== resolvedPin.sha256)
      return yield* fail(
        `The pi-host bundle from ${resolvedPin.release} does not match its pinned sha256`
      )
    yield* hostSync(() => writeFileSync(target, bytes))
    return target
  })
}

/**
 * Stages the device Pi host the shell pins (shell/src/pi-device/pi-host-pin.json) into
 * build/pi-host: the release asset, kept only when its sha256 is the pinned one. Unpinned, the
 * directory is left empty and the app runs no Pi host. A cached file at the pin is reused.
 */
export function stagePiHostBundle(
  options: StagePiHostBundleOptions = {}
): Promise<string | undefined> {
  return runHostEffect(stagePiHostBundleEffect(options))
}
