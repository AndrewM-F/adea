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
import { createMacosDmg } from '@adea-ai/app-framework/macos-dmg'
import {
  canonicalArtifactsBaseUrl,
  canonicalReleasesBaseUrl,
} from '../../../scripts/hutch-cottontail-preflight.mjs'
import { buildCliArtifact } from './cli.mjs'
import { shellRoot, stageShellBuildInputs } from './stage-shell.mjs'

const version = process.env.ADEA_APP_RELEASE_VERSION
if (!version || version.length > 64 || !/^\d+\.\d+\.\d+(?:-dev\.\d+)?$/.test(version))
  throw new Error('build:release requires ADEA_APP_RELEASE_VERSION')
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
await stageShellBuildInputs()
run('node', [join(repositoryRoot, 'scripts', 'verify-release-toolchain.mjs')], shellRoot)

const env = { ...process.env }
if (process.platform === 'darwin' && !env.ELECTROBUN_DEVELOPER_ID?.trim()) {
  // Hutch's built-in release signer accepts `-` for an ad-hoc seal. Keep an
  // explicitly configured Developer ID unchanged; this lane needs no Apple
  // credentials.
  env.ELECTROBUN_DEVELOPER_ID = '-'
}
if (process.platform === 'win32') {
  // Git for Windows supplies GNU tar, which otherwise treats D: as a remote host.
  const tar = spawnSync('tar', ['--version'], { encoding: 'utf8' })
  if (/GNU tar/i.test(tar.stdout ?? '')) env.TAR_OPTIONS = '--force-local'
  // The installer's extractor is rebuilt from the pinned Electrobun source with
  // the framework's shortcut patch, then the stable build packages it.
  run(
    'node',
    [join(repositoryRoot, 'scripts', 'build-windows-electrobun-extractor.mjs')],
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
    run('node', [join(repositoryRoot, 'scripts', 'hutch-cottontail-preflight.mjs')], shellRoot, env)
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
