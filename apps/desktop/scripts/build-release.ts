// build:release: build this platform's stable installer and app archive into
// shell/artifacts, and the adea CLI into dist-cli/release, for the release
// workflow (release:stage-build stages both; release-config.json names the CLI
// build directory under commandArtifacts.cli).
// The workflow sets ADEA_APP_RELEASE_VERSION to the planned release version;
// shell/electrobun.config.ts builds with it.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { macosSigningEnv, tarEnv } from '@adea-ai/app-framework/desktop-build'
import { createMacosDmg } from '@adea-ai/app-framework/macos-dmg'
import { isReleaseVersion } from '@adea-ai/app-framework/release-version'
import {
  canonicalArtifactsBaseUrl,
  canonicalReleasesBaseUrl,
} from '../../../scripts/desktop/hutch-cottontail-preflight.mjs'
import { buildCliArtifact } from './cli.mjs'
import { shellRoot, stageShellBuildInputs } from './stage-shell.mjs'

const version = process.env.ADEA_APP_RELEASE_VERSION
if (!isReleaseVersion(version)) throw new Error('build:release requires ADEA_APP_RELEASE_VERSION')
const repositoryRoot = resolve(shellRoot, '..', '..', '..')

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`)
}

// The client the shell serves, built for the hosted cloud origin
// (apps/desktop/scripts/cloud-config.mjs), then the shell's own workspace.
run('bun', ['run', '--cwd', 'packages/types', 'build'], repositoryRoot)
run('bun', ['scripts/client.mjs'], resolve(shellRoot, '..'), {
  ...process.env,
  ADEA_DESKTOP_RELEASE_BUILD: 'true',
})
run('bun', ['install', '--frozen-lockfile'], shellRoot)
// A release stages the pinned Voice helpers or fails (no development fallback).
await stageShellBuildInputs({ ...process.env, ADEA_DESKTOP_RELEASE_BUILD: 'true' })
run('node', [join(repositoryRoot, 'scripts', 'release', 'verify-release-toolchain.mjs')], shellRoot)

// On macOS, Hutch's built-in release signer gets `-` for an ad-hoc seal unless a
// Developer ID is explicitly configured; this lane needs no Apple credentials. On
// Windows, Git for Windows' GNU tar is told D: is not a remote host.
const env: NodeJS.ProcessEnv = {
  ...tarEnv(macosSigningEnv(process.env, process.platform, 'stable')),
}
if (process.platform === 'win32') {
  // The installer's extractor is rebuilt from the pinned Electrobun source with
  // the framework's shortcut patch, then the stable build packages it.
  // The Windows npm shim is shell-only. Reuse Bun's resolved native executable.
  run(
    process.execPath,
    [join(repositoryRoot, 'scripts', 'build', 'build-windows-electrobun-extractor.mjs')],
    shellRoot,
    env
  )
} else {
  if (process.platform === 'linux') {
    // A private Hutch home and the canonical artifact hosts the paired Hutch's
    // Cottontail dependency is checked against before the build.
    env.HUTCH_HOME = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'adea-hutch-'))
    env.DASH_ARTIFACTS_BASE_URL = canonicalArtifactsBaseUrl
    env.ELECTROBUN_RELEASES_BASE_URL = canonicalReleasesBaseUrl
    run(
      'node',
      [join(repositoryRoot, 'scripts', 'desktop', 'hutch-cottontail-preflight.mjs')],
      shellRoot,
      env
    )
  }
  // macOS: the disk image is created below with the framework's sized image.
  env.ADEA_RELEASE_EXTERNAL_DMG = '1'
  run('bunx', ['--bun', 'electrobun', 'prepare'], shellRoot, env)
  run('bunx', ['--bun', 'electrobun', 'build', '--env=stable'], shellRoot, env)
  if (process.platform === 'darwin')
    createMacosDmg({
      appName: 'Adea',
      appPath: join(shellRoot, 'build', `stable-macos-${process.arch}`, 'Adea.app'),
      outputPath: join(shellRoot, 'artifacts', `macos-${process.arch}-Adea.dmg`),
    })
}

// The headless CLI for the same release: a release target record on the
// canonical origin and the digest-pinned Pi host, on this runner's pinned Bun.
const cliOut = resolve(shellRoot, '..', 'dist-cli')
const cliRelease = join(cliOut, 'release')
rmSync(cliRelease, { recursive: true, force: true })
const cliRoot = await buildCliArtifact({
  outDir: cliOut,
  env: { ...process.env, ADEA_DESKTOP_RELEASE_BUILD: 'true' },
})
renameSync(cliRoot, cliRelease)
