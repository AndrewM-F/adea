// Builds the `adea` CLI artifact for the platform it runs on (docs/specs/adea-cli.md, "Artifact").
//
// The artifact is the desktop's own runtime shape without CEF: the pinned Bun runtime, the CLI
// bundled for Bun, the digest-pinned pi-host bundle and the build target record, laid out as
//
//   adea-<version>-<os>-<arch>/
//     bin/adea (bin/adea.cmd on Windows)   runs lib/adea.js on lib/bun
//     lib/bun (bun.exe)                     the runtime the Pi host also runs on
//     lib/bunfig.toml                       empty: the launcher names it as Bun's only config
//     lib/adea.js                           the CLI
//     lib/chunks/adea.*.js                  the CLI's per-command modules, loaded on use
//     lib/herdr-core/                       the pinned terminal Core and companion files
//     lib/pi-host/pi-host.js                the pinned pi-host bundle (absent while unpinned)
//     lib/roam-bridge/bridge.mjs            the pinned Pi Roam bridge, the desktop app's own
//     lib/adea-desktop-target.json          release | local | hosted-dev, and the cloud origin
//     LICENSE, NOTICE                       Adea's licence and third-party notices
//     manifest.json                         sha256 of every file above
//
// The CLI resolves the bundle and target next to lib/adea.js, and runs the Pi host on its own
// runtime (process.execPath), exactly as the packaged desktop app does. The release matrix builds
// one artifact per platform natively, so the runtime is the build host's pinned Bun.
//
// The host module for apps/desktop/scripts/cli.ts, whose IO runs on Effect.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isReleaseVersion } from '@adea-ai/app-framework/release-version'
import { Effect } from 'effect'

import {
  DESKTOP_TARGET_FILE,
  desktopBuildTarget,
  serializeDesktopTarget,
} from '../../apps/desktop/scripts/cloud-config.ts'
import { hostCommandEffect } from '../tooling/host-command.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'
import { coreTarget, readCorePin, stageHerdrCore } from './herdr-core.ts'
import { stageRoamBridge } from './roam-bridge.ts'
import { shellRoot, stagePiHostBundle } from './stage-shell.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macos',
  linux: 'linux',
  win32: 'windows',
}

const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

function digestOf(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function filesUnder(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(path))
    else files.push(path)
  }
  // The array is built by this call, so sorting it in place is the same result as `toSorted`;
  // the root tsconfig's ES2022 library target has no `toSorted`.
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  return files.sort()
}

/** The artifact's directory name for one version and platform. */
export function cliArtifactName(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch
): string {
  const os = PLATFORM_NAMES[platform]
  if (!os) throw new Error(`The adea CLI has no artifact for ${platform}`)
  return `adea-${version}-${os}-${arch}`
}

/**
 * The launcher: runs the bundled CLI on the bundled runtime, passing every argument through. The
 * CLI is run from any folder, a cloned repository's among them, so Bun is told to read neither
 * that folder's bunfig.toml nor its .env files.
 */
export function cliLauncher(platform: string = process.platform): string {
  if (platform === 'win32')
    return [
      '@echo off',
      'setlocal EnableExtensions DisableDelayedExpansion',
      'set "ERRORLEVEL="',
      // Entering a subroutine gives cmd the batch file's full path after a quoted PATH invocation.
      'call :resolveLauncher',
      '"%adeaBin%..\\lib\\bun.exe" --no-env-file "--config=%adeaBin%..\\lib\\bunfig.toml" "%adeaBin%..\\lib\\adea.js" %*',
      'exit /b %ERRORLEVEL%',
      ':resolveLauncher',
      'set "adeaBin=%~dp0"',
      'exit /b 0',
      '',
    ].join('\r\n')
  return [
    '#!/bin/sh',
    'set -eu',
    'self="$0"',
    // Resolve a symlinked launcher (an install puts bin/adea on PATH through a link).
    'while [ -L "$self" ]; do',
    '  link="$(readlink "$self")"',
    '  case "$link" in /*) self="$link" ;; *) self="$(dirname "$self")/$link" ;; esac',
    'done',
    'lib="$(cd "$(dirname "$self")/../lib" && pwd)"',
    'exec "$lib/bun" --no-env-file "--config=$lib/bunfig.toml" "$lib/adea.js" "$@"',
    '',
  ].join('\n')
}

export type BuildCliArtifactOptions = {
  outDir?: string
  env?: Readonly<Record<string, string | undefined>>
  runtime?: string
  platform?: string
  arch?: string
  stagePiHost?: (options: { directory: string }) => Promise<string | undefined>
  /** Builds the pinned Pi Roam bridge, or reuses the desktop build's; returns the file. */
  stageBridge?: () => Promise<string>
}

function buildCliArtifactEffect({
  outDir = join(desktopRoot, 'dist-cli'),
  env = process.env,
  runtime = process.execPath,
  platform = process.platform,
  arch = process.arch,
  stagePiHost = stagePiHostBundle,
  stageBridge = stageRoamBridge,
}: BuildCliArtifactOptions): Effect.Effect<string, HostOperationFailure> {
  return Effect.gen(function* () {
    // The release workflow plans the version (the Release Please package version),
    // exactly as shell/electrobun.config.ts builds the desktop app with it.
    const version: unknown =
      env.ADEA_APP_RELEASE_VERSION ||
      (
        JSON.parse(
          yield* hostSync(() => readFileSync(join(desktopRoot, 'package.json'), 'utf8'))
        ) as { version: unknown }
      ).version
    if (!isReleaseVersion(version))
      return yield* fail('The adea CLI version must be a release version')
    const release = env.ADEA_DESKTOP_RELEASE_BUILD === 'true'
    const target = yield* hostSync(() =>
      desktopBuildTarget({
        explicit: env.ADEA_CLOUD_ORIGIN || undefined,
        release,
        allowHosted: env.ADEA_ALLOW_HOSTED_CLOUD,
      })
    )
    const root = join(outDir, yield* hostSync(() => cliArtifactName(version, platform, arch)))
    yield* hostSync(() => rmSync(root, { recursive: true, force: true }))
    const lib = join(root, 'lib')
    yield* hostSync(() => mkdirSync(join(root, 'bin'), { recursive: true }))
    yield* hostSync(() => mkdirSync(lib, { recursive: true }))

    // A release never ships without its Pi host, so the pin is settled before anything is built.
    const piHost = yield* hostNative(() => stagePiHost({ directory: join(lib, 'pi-host') }))
    if (release && !piHost)
      return yield* fail('A release adea CLI needs the pinned pi-host bundle; the pin is empty')

    const bridge = yield* hostNative(() => stageBridge())
    yield* hostSync(() => mkdirSync(join(lib, 'roam-bridge')))
    yield* hostSync(() => copyFileSync(bridge, join(lib, 'roam-bridge', 'bridge.mjs')))

    const corePin = yield* hostSync(() => readCorePin(shellRoot))
    const coreTargetName = yield* hostSync(() => coreTarget(platform, arch))
    yield* hostNative(() =>
      stageHerdrCore({
        pin: corePin,
        target: coreTargetName,
        directory: join(lib, 'herdr-core'),
      })
    )

    const bundled = yield* hostCommandEffect(
      runtime,
      [
        'build',
        join(shellRoot, 'src', 'cli', 'main.ts'),
        '--target=bun',
        '--minify',
        // Each command's modules are their own chunks (lib/chunks), loaded when the command runs:
        // `adea --help` and `adea status` start without the Pi device, the updater or the relay.
        '--splitting',
        '--entry-naming=adea.[ext]',
        '--chunk-naming=chunks/adea.[name].[hash].[ext]',
        `--define=ADEA_CLI_BUILD_VERSION=${JSON.stringify(version)}`,
        '--outdir',
        lib,
      ],
      { cwd: desktopRoot, env: { ...env } }
    )
    if (bundled.status !== 0) return yield* fail('The adea CLI bundle failed')

    const runtimeName = platform === 'win32' ? 'bun.exe' : 'bun'
    yield* hostSync(() => copyFileSync(runtime, join(lib, runtimeName)))
    yield* hostSync(() => chmodSync(join(lib, runtimeName), 0o755))
    yield* hostSync(() => writeFileSync(join(lib, 'bunfig.toml'), ''))

    yield* hostSync(() =>
      writeFileSync(join(lib, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))
    )

    const launcher = join(root, 'bin', platform === 'win32' ? 'adea.cmd' : 'adea')
    yield* hostSync(() => writeFileSync(launcher, cliLauncher(platform)))
    yield* hostSync(() => chmodSync(launcher, 0o755))

    for (const name of ['LICENSE', 'NOTICE'])
      yield* hostSync(() => copyFileSync(join(repositoryRoot, name), join(root, name)))

    const files = yield* hostSync(() =>
      Object.fromEntries(
        filesUnder(root).map((path) => [
          relative(root, path).split('\\').join('/'),
          { sha256: digestOf(path), bytes: statSync(path).size },
        ])
      )
    )
    yield* hostSync(() =>
      writeFileSync(
        join(root, 'manifest.json'),
        `${JSON.stringify({ name: 'adea', version, platform, arch, target, files }, null, 2)}\n`
      )
    )
    return root
  })
}

/**
 * Builds the artifact into `outDir` and returns its directory. A release build requires the pinned
 * pi-host bundle; a development build without a pin carries none and serves `no_bundle`.
 */
export function buildCliArtifact(options: BuildCliArtifactOptions = {}): Promise<string> {
  return runHostEffect(buildCliArtifactEffect(options))
}

function mainEffect(argv: readonly string[]): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const outDir = argv[0]
    const root = yield* buildCliArtifactEffect(outDir ? { outDir } : {})
    yield* Effect.sync(() => console.log(root))
  })
}

export function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  return runHostMain(mainEffect(argv))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
