// Builds the `adea` CLI artifact for the platform it runs on (docs/specs/adea-cli.md, "Artifact").
//
// The artifact is the desktop's own runtime shape without CEF: the pinned Bun runtime, the CLI
// bundled for Bun, the digest-pinned pi-host bundle and the build target record, laid out as
//
//   adea-<version>-<os>-<arch>/
//     bin/adea (bin/adea.cmd on Windows)   runs lib/adea.js on lib/bun
//     lib/bun (bun.exe)                     the runtime the Pi host also runs on
//     lib/adea.js                           the CLI
//     lib/chunks/adea.*.js                  the CLI's per-command modules, loaded on use
//     lib/herdr-core/                       the pinned terminal Core and companion files
//     lib/pi-host/pi-host.js                the pinned pi-host bundle (absent while unpinned)
//     lib/adea-desktop-target.json          release | local | hosted-dev, and the cloud origin
//     manifest.json                         sha256 of every file above
//
// The CLI resolves the bundle and target next to lib/adea.js, and runs the Pi host on its own
// runtime (process.execPath), exactly as the packaged desktop app does. The release matrix builds
// one artifact per platform natively, so the runtime is the build host's pinned Bun.
import { spawnSync } from 'node:child_process'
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
import { dirname, join, relative } from 'node:path'

import { isReleaseVersion } from '@adea-ai/app-framework/release-version'

import { DESKTOP_TARGET_FILE, desktopBuildTarget, serializeDesktopTarget } from './cloud-config.ts'
import { coreTarget, readCorePin, stageHerdrCore } from './herdr-core.ts'
import { shellRoot, stagePiHostBundle } from './stage-shell.ts'

const desktopRoot = dirname(import.meta.dir)

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macos',
  linux: 'linux',
  win32: 'windows',
}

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

/** The launcher: runs the bundled CLI on the bundled runtime, passing every argument through. */
export function cliLauncher(platform: string = process.platform): string {
  if (platform === 'win32')
    return [
      '@echo off',
      'setlocal EnableExtensions DisableDelayedExpansion',
      'set "ERRORLEVEL="',
      // Entering a subroutine gives cmd the batch file's full path after a quoted PATH invocation.
      'call :resolveLauncher',
      '"%adeaBin%..\\lib\\bun.exe" "%adeaBin%..\\lib\\adea.js" %*',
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
    'exec "$lib/bun" "$lib/adea.js" "$@"',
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
}

/**
 * Builds the artifact into `outDir` and returns its directory. A release build requires the pinned
 * pi-host bundle; a development build without a pin carries none and serves `no_bundle`.
 */
export async function buildCliArtifact({
  outDir = join(desktopRoot, 'dist-cli'),
  env = process.env,
  runtime = process.execPath,
  platform = process.platform,
  arch = process.arch,
  stagePiHost = stagePiHostBundle,
}: BuildCliArtifactOptions = {}): Promise<string> {
  // The release workflow plans the version (the Release Please package version),
  // exactly as shell/electrobun.config.ts builds the desktop app with it.
  const version: unknown =
    env.ADEA_APP_RELEASE_VERSION ||
    (JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { version: unknown })
      .version
  if (!isReleaseVersion(version)) throw new Error('The adea CLI version must be a release version')
  const release = env.ADEA_DESKTOP_RELEASE_BUILD === 'true'
  const target = desktopBuildTarget({
    explicit: env.ADEA_CLOUD_ORIGIN || undefined,
    release,
    allowHosted: env.ADEA_ALLOW_HOSTED_CLOUD,
  })
  const root = join(outDir, cliArtifactName(version, platform, arch))
  rmSync(root, { recursive: true, force: true })
  const lib = join(root, 'lib')
  mkdirSync(join(root, 'bin'), { recursive: true })
  mkdirSync(lib, { recursive: true })

  // A release never ships without its Pi host, so the pin is settled before anything is built.
  const piHost = await stagePiHost({ directory: join(lib, 'pi-host') })
  if (release && !piHost)
    throw new Error('A release adea CLI needs the pinned pi-host bundle; the pin is empty')

  await stageHerdrCore({
    pin: readCorePin(shellRoot),
    target: coreTarget(platform, arch),
    directory: join(lib, 'herdr-core'),
  })

  const bundled = spawnSync(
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
    { cwd: desktopRoot, stdio: 'inherit', env }
  )
  if (bundled.status !== 0) throw new Error('The adea CLI bundle failed')

  const runtimeName = platform === 'win32' ? 'bun.exe' : 'bun'
  copyFileSync(runtime, join(lib, runtimeName))
  chmodSync(join(lib, runtimeName), 0o755)

  writeFileSync(join(lib, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))

  const launcher = join(root, 'bin', platform === 'win32' ? 'adea.cmd' : 'adea')
  writeFileSync(launcher, cliLauncher(platform))
  chmodSync(launcher, 0o755)

  const files = Object.fromEntries(
    filesUnder(root).map((path) => [
      relative(root, path).split('\\').join('/'),
      { sha256: digestOf(path), bytes: statSync(path).size },
    ])
  )
  writeFileSync(
    join(root, 'manifest.json'),
    `${JSON.stringify({ name: 'adea', version, platform, arch, target, files }, null, 2)}\n`
  )
  return root
}

if (import.meta.main) {
  const outDir = process.argv[2]
  const root = await buildCliArtifact(outDir ? { outDir } : {})
  console.log(root)
}
