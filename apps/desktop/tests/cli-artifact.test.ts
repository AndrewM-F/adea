// The `adea` CLI artifact (apps/desktop/scripts/cli.ts): its layout, its manifest, and that the
// installed launcher runs the bundled CLI on the bundled runtime, from any working directory and
// through a symlink on PATH.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCliArtifact, cliArtifactName, cliLauncher } from '../scripts/cli.ts'

const scratch = mkdtempSync(join(tmpdir(), 'adea-cli-artifact-'))
let root = ''

/** Stands in for the pinned download: the artifact carries whatever the stage step kept. */
async function stageFakePiHost({ directory }: { directory: string }) {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'pi-host.js')
  writeFileSync(path, 'console.log("pi-host")\n')
  return path
}

async function stageFakeBridge() {
  const path = join(scratch, 'bridge.mjs')
  writeFileSync(path, 'console.log("bridge")\n')
  return path
}

beforeAll(async () => {
  root = await buildCliArtifact({
    outDir: join(scratch, 'out'),
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stagePiHost: stageFakePiHost,
    stageBridge: stageFakeBridge,
  })
}, 120_000)

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function run(launcher: string, args: string[], cwd = tmpdir()) {
  return spawnSync(launcher, args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ADEA_DATA_DIR: join(scratch, 'data') },
  })
}

describe('adea CLI artifact', () => {
  test('is named for its version and platform, and never for an unsupported one', () => {
    expect(cliArtifactName('1.2.3', 'linux', 'arm64')).toBe('adea-1.2.3-linux-arm64')
    expect(cliArtifactName('1.2.3', 'darwin', 'arm64')).toBe('adea-1.2.3-macos-arm64')
    expect(cliArtifactName('1.2.3', 'win32', 'x64')).toBe('adea-1.2.3-windows-x64')
    expect(() => cliArtifactName('1.2.3', 'aix', 'ppc64')).toThrow(/no artifact/)
    expect(cliLauncher('win32')).toContain('lib\\bun.exe')
  })

  test('carries the runtime, the CLI, the Pi host, the target record and a manifest of all of them', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as {
      name: string
      target: { mode: string; cloudOrigin: string }
      files: Record<string, { sha256: string; bytes: number }>
    }
    expect(manifest.name).toBe('adea')
    // A development build targets loopback and says so.
    expect(manifest.target).toEqual({ mode: 'local', cloudOrigin: 'http://localhost:3000' })
    const listed = Object.keys(manifest.files)
    expect(listed.filter((path) => !path.startsWith('lib/chunks/')).toSorted()).toEqual(
      [
        'LICENSE',
        'NOTICE',
        'bin/adea',
        'lib/adea-desktop-target.json',
        'lib/adea.js',
        'lib/bun',
        'lib/bunfig.toml',
        'lib/herdr-core/LICENSE',
        'lib/herdr-core/THIRD-PARTY-NOTICES',
        'lib/herdr-core/herdr-core',
        'lib/herdr-core/herdr-core.json',
        'lib/pi-host/pi-host.js',
        'lib/roam-bridge/bridge.mjs',
      ].toSorted()
    )
    // The commands' modules are split out of the entry and listed like every other file.
    const chunks = listed.filter((path) => path.startsWith('lib/chunks/'))
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk).toMatch(/^lib\/chunks\/adea\.[\w.-]+\.js$/)
    // The entry alone stays small: --help and status never parse the Pi device or the updater.
    expect(manifest.files['lib/adea.js']!.bytes).toBeLessThan(64 * 1024)
    for (const [path, entry] of Object.entries(manifest.files))
      expect(
        createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex')
      ).toBe(entry.sha256)
    expect(lstatSync(join(root, 'bin', 'adea')).mode & 0o111).not.toBe(0)
  })

  test('runs from any directory and through a symlink on PATH', () => {
    const version = JSON.parse(
      readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')
    ).version
    const direct = run(join(root, 'bin', 'adea'), ['--version'])
    expect(direct.status).toBe(0)
    expect(direct.stdout.trim()).toBe(version)
    const linkDir = join(scratch, 'path-bin')
    mkdirSync(linkDir, { recursive: true })
    symlinkSync(join(root, 'bin', 'adea'), join(linkDir, 'adea'))
    const linked = run(join(linkDir, 'adea'), ['status', '--json', '--secret-store', 'file'])
    expect(linked.status).toBe(0)
    const status = JSON.parse(linked.stdout) as Record<string, unknown>
    expect(status.secretStore).toBe('file')
    expect(status.unavailable).toContain('native updater')
  })

  test('reads no Bun config or .env from the folder it runs in', () => {
    const folder = join(scratch, 'project')
    const marker = join(folder, 'preloaded')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
    writeFileSync(
      join(folder, 'preload.ts'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')\n`
    )
    const other = join(folder, 'other-data')
    // The folder's own .env must not choose where the CLI keeps its state.
    writeFileSync(join(folder, '.env'), `ADEA_DATA_DIR=${other}\n`)
    const status = spawnSync(
      join(root, 'bin', 'adea'),
      ['status', '--json', '--secret-store', 'file'],
      {
        cwd: folder,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: join(scratch, 'home') },
      }
    )
    expect(status.status).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect((JSON.parse(status.stdout) as { dataDir: string }).dataDir).not.toBe(other)
    expect(cliLauncher('win32')).toContain('--no-env-file "--config=%adeaBin%..\\lib\\bunfig.toml"')
  })

  test('a release build refuses to ship without the pinned Pi host', async () => {
    await expect(
      buildCliArtifact({
        outDir: join(scratch, 'release'),
        env: { PATH: process.env.PATH, ADEA_DESKTOP_RELEASE_BUILD: 'true' },
        stagePiHost: async () => undefined,
        stageBridge: stageFakeBridge,
      })
    ).rejects.toThrow(/pinned pi-host bundle/)
  }, 120_000)

  test('reports the planned release version, including a dev release suffix', async () => {
    const dev = await buildCliArtifact({
      outDir: join(scratch, 'dev'),
      env: { PATH: process.env.PATH, ADEA_APP_RELEASE_VERSION: '1.2.3-dev.4' },
      stagePiHost: stageFakePiHost,
      stageBridge: stageFakeBridge,
    })
    expect(dev).toBe(join(scratch, 'dev', cliArtifactName('1.2.3-dev.4')))
    const reported = run(join(dev, 'bin', 'adea'), ['--version'])
    expect(reported.status).toBe(0)
    expect(reported.stdout.trim()).toBe('1.2.3-dev.4')
    await expect(
      buildCliArtifact({
        outDir: join(scratch, 'bad'),
        env: { PATH: process.env.PATH, ADEA_APP_RELEASE_VERSION: '1.2.3; rm -rf /' },
        stagePiHost: stageFakePiHost,
        stageBridge: stageFakeBridge,
      })
    ).rejects.toThrow(/release version/)
  }, 120_000)
})
