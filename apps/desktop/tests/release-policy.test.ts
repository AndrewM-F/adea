import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const policy = (name: string) =>
  JSON.parse(readFileSync(join(root, 'apps/desktop/release-policy', name), 'utf8')) as Record<
    string,
    unknown
  >
const catalog = policy('stable-catalog.json')
const apt = policy('apt-repository.json')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

test('the stable catalog policy carries Adea cask and WinGet identity', () => {
  expect(catalog).toMatchObject({
    name: 'Adea',
    description: 'Desktop workspace for local coding agents',
    homepage: 'https://adea.dev/',
    releaseBase: 'https://adea.dev/releases/adea/',
    homebrew: { artifact: 'Adea-{tag}-macos-arm64.dmg', token: 'adea', bundle: 'Adea.app' },
    winget: {
      artifact: 'Adea-{tag}-windows-x64-Setup.zip',
      identifier: 'Adea.Adea',
      publisher: 'Adea',
      license: 'Apache-2.0',
    },
  })
  expect((catalog.homebrew as { artifact: string }).artifact.replace('{tag}', 'v1.2.3')).toBe(
    'Adea-v1.2.3-macos-arm64.dmg'
  )
  expect((catalog.winget as { artifact: string }).artifact.replace('{tag}', 'v1.2.3')).toBe(
    'Adea-v1.2.3-windows-x64-Setup.zip'
  )
})

test('the APT policy carries the Adea Daily amd64 identity', () => {
  expect(apt).toMatchObject({
    packageName: 'adea-desktop',
    architecture: 'amd64',
    assetName: 'Adea-{tag}-linux-x64.deb',
    suite: 'daily',
    origin: 'Adea',
  })
  expect((apt.assetName as string).replace('{tag}', 'v1.2.3')).toBe('Adea-v1.2.3-linux-x64.deb')
})

test('the published release CLI consumes the stable catalog policy', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-stable-catalog-'))
  try {
    const artifact = Buffer.from('installer')
    const tag = 'v1.2.3'
    const sourceSha = 'a'.repeat(40)
    const asset = {
      name: 'Adea-v1.2.3-macos-arm64.dmg',
      size: artifact.length,
      sha256: sha256(artifact),
    }
    const write = (name: string, value: unknown) => {
      const path = join(scratch, name)
      writeFileSync(path, JSON.stringify(value))
      return path
    }
    const artifactPath = join(scratch, asset.name)
    writeFileSync(artifactPath, artifact)
    const receipt = {
      schema: 'stable-catalog.v1',
      channel: 'homebrew',
      tag,
      sourceSha,
      asset,
      platform: 'macos-arm64',
      freshInstall: true,
      launch: true,
      upgrade: true,
      profileRetained: true,
      managerOwnsUpdates: true,
      developerId: true,
      notarized: true,
    }
    const manifest = { tag, assets: [asset] }
    const out = join(scratch, 'out')
    const result = Bun.spawnSync(
      [
        join(root, 'apps/desktop/node_modules/.bin/adea-release'),
        'prepare-stable-catalog',
        'homebrew',
        'preflight',
        sourceSha,
        join(root, 'apps/desktop/release-policy/stable-catalog.json'),
        write('receipt.json', receipt),
        write('manifest.json', manifest),
        artifactPath,
        out,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    )
    if (result.exitCode !== 0) throw new Error(`adea-release failed: ${result.stderr.toString()}`)
    const cask = readFileSync(join(out, 'Casks/adea.rb'), 'utf8')
    expect(cask).toContain('cask "adea"')
    expect(cask).toContain('version "1.2.3"')
    expect(cask).toContain(
      'url "https://adea.dev/releases/adea/v1.2.3/Adea-v1.2.3-macos-arm64.dmg"'
    )
    expect(cask).toContain('app "Adea.app"')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
