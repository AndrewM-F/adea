// `adea update` (docs/specs/adea-cli.md): the signed channel descriptor is the only authority for
// a new release, the archive must match it and its own manifest and run before anything switches,
// and only the installer's own PATH entry is repointed.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { signReleaseDescriptor } from '@adea-ai/app-framework/signed-release'

import { CLI_VERSION, runCli, type CliIo } from '../shell/src/cli/main'
import { readCliConfig } from '../shell/src/cli/state'
import {
  checkArchiveListing,
  checkArchiveTypes,
  cliDiscoveryName,
  cliPlatform,
  cliUpdateTrust,
  defaultUpdateChannel,
  locateCliInstall,
  parseCliUpdateChannel,
  updateCli,
  type CliInstall,
} from '../shell/src/cli/update'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-cli-update-'))
  directories.push(directory)
  return directory
}

const REPOSITORY = 'adea-ai/adea'
const PLATFORM = 'linux-x64' as const
const unix = process.platform !== 'win32'

function keyPair(): { keys: Record<string, string>; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12)
  return { keys: { 'test-cli': raw.toString('base64') }, privateKey }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

type ReleaseFixture = {
  /** Reported by the launcher; the signed version unless a test breaks it. */
  reports?: string
  /** Changes the tree after its manifest is written. */
  tamper?: (root: string) => void
  /** An extra top-level entry beside the release root. */
  stray?: boolean
}

/** A release archive in the artifact's layout, packed with the system tar as release staging does. */
function buildArchive(version: string, fixture: ReleaseFixture = {}): Uint8Array {
  const work = temporary()
  const root = `adea-cli-v${version}-${PLATFORM}`
  const tree = join(work, root)
  mkdirSync(join(tree, 'bin'), { recursive: true })
  mkdirSync(join(tree, 'lib'), { recursive: true })
  writeFileSync(join(tree, 'bin', 'adea'), `#!/bin/sh\necho ${fixture.reports ?? version}\n`)
  chmodSync(join(tree, 'bin', 'adea'), 0o755)
  writeFileSync(join(tree, 'lib', 'adea.js'), `// adea ${version}\n`)
  const files: Record<string, { sha256: string; bytes: number }> = {}
  for (const path of ['bin/adea', 'lib/adea.js']) {
    const bytes = readFileSync(join(tree, path))
    files[path] = { sha256: digest(bytes), bytes: bytes.length }
  }
  writeFileSync(join(tree, 'manifest.json'), JSON.stringify({ name: 'adea', version, files }))
  fixture.tamper?.(tree)
  const entries = [root]
  if (fixture.stray) {
    writeFileSync(join(work, 'stray.txt'), 'outside the release\n')
    entries.push('stray.txt')
  }
  const archive = join(work, `${root}.tar.gz`)
  const packed = Bun.spawnSync(['tar', '-czf', archive, '-C', work, ...entries])
  expect(packed.exitCode).toBe(0)
  return new Uint8Array(readFileSync(archive))
}

type Server = { fetch: typeof fetch; requests: string[] }

const FEED = 'https://adea.dev/releases/adea/'

/** The R2 release feed holding one stable release: its channel pointer, ledger, release.json,
 * signed CLI descriptor and archive. */
function releaseServer(options: {
  version: string
  archive: Uint8Array
  privateKey: KeyObject
  /** Signs a digest other than the archive's own. */
  signedDigest?: string
  /** Signs an archive URL other than the feed's. */
  assetUrl?: string
  /** Leaves the descriptor out of the release's asset inventory. */
  unlisted?: boolean
}): Server {
  const tag = `v${options.version}`
  const asset = `adea-cli-${tag}-${PLATFORM}.tar.gz`
  const discovery = cliDiscoveryName('stable', PLATFORM)
  const sha256 = options.signedDigest ?? digest(options.archive)
  const signed = new TextEncoder().encode(
    JSON.stringify(
      signReleaseDescriptor(
        {
          schema: 2,
          appId: 'dev.adea.cli',
          repository: REPOSITORY,
          channel: 'stable',
          tag,
          version: options.version,
          sourceSha: 'a'.repeat(40),
          workflowSha: 'b'.repeat(40),
          runId: '42',
          runAttempt: 1,
          platform: 'linux',
          arch: 'x64',
          asset: {
            name: asset,
            url: options.assetUrl ?? `${FEED}${tag}/${asset}`,
            size: options.archive.byteLength,
            sha256,
          },
          keyId: 'test-cli',
        },
        options.privateKey
      )
    )
  )
  const release = {
    tag,
    channel: 'stable',
    publishedAt: '2026-10-31T12:00:00Z',
    assets: [
      ...(options.unlisted
        ? []
        : [{ name: discovery, size: signed.byteLength, sha256: digest(signed) }]),
      { name: asset, size: options.archive.byteLength, sha256 },
    ],
  }
  const objects = new Map<string, Uint8Array | object>([
    [`${FEED}channels/stable.json`, release],
    [`${FEED}${tag}/release.json`, release],
    [
      `${FEED}index.json`,
      {
        schema: 1,
        app: 'adea',
        releases: [
          {
            tag,
            kind: 'stable',
            version: options.version,
            sourceSha: 'a'.repeat(40),
            publishedAt: '2026-10-30T12:00:00Z',
            promotedAt: '2026-10-31T12:00:00Z',
          },
        ],
      },
    ],
    [`${FEED}${tag}/${discovery}`, signed],
    [`${FEED}${tag}/${asset}`, options.archive],
  ])
  const requests: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    requests.push(url)
    const object = objects.get(url)
    if (object === undefined) return new Response('not found', { status: 404 })
    if (!(object instanceof Uint8Array)) return Response.json(object)
    return new Response(object, { headers: { 'content-length': String(object.byteLength) } })
  }) as typeof fetch
  return { fetch: fetchImpl, requests }
}

/** An install as install.sh leaves it: releases, the running one, an older one and the PATH link. */
function installed(currentVersion = '0.112.0'): {
  base: string
  install: CliInstall
  entryDir: string
  link: string
  environment: Record<string, string>
} {
  const base = temporary()
  const releasesDir = join(base, 'releases')
  const current = `adea-cli-v${currentVersion}-${PLATFORM}`
  for (const name of [current, `adea-cli-v0.111.0-${PLATFORM}`]) {
    mkdirSync(join(releasesDir, name, 'bin'), { recursive: true })
    mkdirSync(join(releasesDir, name, 'lib'), { recursive: true })
    writeFileSync(join(releasesDir, name, 'bin', 'adea'), '#!/bin/sh\n')
  }
  const binDir = join(base, 'bin')
  mkdirSync(binDir)
  const link = join(binDir, 'adea')
  symlinkSync(join(releasesDir, current, 'bin', 'adea'), link)
  const environment = { ADEA_BIN_DIR: binDir }
  const entryDir = join(releasesDir, current, 'lib')
  const install = locateCliInstall(entryDir, { platform: PLATFORM, environment })!
  return { base, install, entryDir, link, environment }
}

describe.if(unix)('adea update', () => {
  test('installs the newest signed release beside the running one and repoints the PATH link', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey,
    })
    const { install, link } = installed()
    const result = await updateCli({
      currentVersion: '0.112.0',
      channel: 'stable',
      platform: PLATFORM,
      install,
      keys,
      fetchImpl: server.fetch,
    })
    const next = join(install.releasesDir, `adea-cli-v0.113.0-${PLATFORM}`)
    expect(result).toMatchObject({ status: 'updated', from: '0.112.0', version: '0.113.0' })
    expect(result.status === 'updated' && result.linked).toBe(true)
    expect(readlinkSync(link)).toBe(join(next, 'bin', 'adea'))
    expect(Bun.spawnSync([link, '--version']).stdout.toString().trim()).toBe('0.113.0')
    // The running release stays (a service may still run it); the older one goes, and so does
    // every staging directory.
    expect(readdirSync(install.releasesDir).toSorted()).toEqual([
      `adea-cli-v0.112.0-${PLATFORM}`,
      `adea-cli-v0.113.0-${PLATFORM}`,
    ])
    expect(JSON.parse(readFileSync(join(next, 'manifest.json'), 'utf8')).version).toBe('0.113.0')
    // Everything comes from the feed: the channel pointer, then the descriptor it lists, then
    // the archive the descriptor signs.
    expect(server.requests).toEqual([
      `${FEED}channels/stable.json`,
      `${FEED}v0.113.0/cli-stable-${PLATFORM}.json`,
      `${FEED}v0.113.0/adea-cli-v0.113.0-${PLATFORM}.tar.gz`,
    ])
  })

  test('sweeps what an interrupted update left and keeps a release a service unit still names', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey,
    })
    const { base, install } = installed()
    const now = Date.now()
    // A Ctrl-C skips the cleanup: an old staging directory and an old half-moved release stay.
    const stale = join(install.releasesDir, '.adea-update-abc123')
    const half = join(install.releasesDir, `.adea-cli-v0.110.0-${PLATFORM}.new`)
    const running = join(install.releasesDir, '.adea-update-running')
    for (const path of [stale, half, running]) mkdirSync(path)
    const old = new Date(now - 2 * 60 * 60_000)
    for (const path of [stale, half]) utimesSync(path, old, old)
    // A unit written before units named the launcher still names the older release.
    const home = join(base, 'home')
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'systemd', 'user', 'adea.service'),
      `[Service]\nExecStart=${join(install.releasesDir, `adea-cli-v0.111.0-${PLATFORM}`, 'lib', 'bun')} serve\n`
    )
    const result = await updateCli({
      currentVersion: '0.112.0',
      channel: 'stable',
      platform: PLATFORM,
      install,
      keys,
      fetchImpl: server.fetch,
      home,
      now: () => now,
    })
    expect(result.status).toBe('updated')
    // A leftover younger than an hour may be another update still running, and stays.
    expect(readdirSync(install.releasesDir).toSorted()).toEqual([
      '.adea-update-running',
      `adea-cli-v0.111.0-${PLATFORM}`,
      `adea-cli-v0.112.0-${PLATFORM}`,
      `adea-cli-v0.113.0-${PLATFORM}`,
    ])
  })

  test('reports an up-to-date install and changes nothing', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.112.0',
      archive: buildArchive('0.112.0'),
      privateKey,
    })
    const { install, link } = installed()
    const before = readlinkSync(link)
    const result = await updateCli({
      currentVersion: '0.112.0',
      channel: 'stable',
      platform: PLATFORM,
      install,
      keys,
      fetchImpl: server.fetch,
    })
    expect(result).toEqual({ status: 'current', version: '0.112.0', channel: 'stable' })
    expect(readlinkSync(link)).toBe(before)
    expect(server.requests.some((url) => url.endsWith('.tar.gz'))).toBe(false)
  })

  test('--check names the available release without downloading it', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey,
    })
    const result = await updateCli({
      currentVersion: '0.112.0',
      channel: 'stable',
      platform: PLATFORM,
      install: null,
      check: true,
      keys,
      fetchImpl: server.fetch,
    })
    expect(result).toEqual({ status: 'available', version: '0.113.0', channel: 'stable' })
    expect(server.requests.some((url) => url.endsWith('.tar.gz'))).toBe(false)
  })

  test('refuses a descriptor signed by a key outside the release policy', async () => {
    const { keys } = keyPair()
    const stranger = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey: stranger.privateKey,
    })
    const { install, link } = installed()
    const before = readlinkSync(link)
    await expect(
      updateCli({
        currentVersion: '0.112.0',
        channel: 'stable',
        platform: PLATFORM,
        install,
        keys,
        fetchImpl: server.fetch,
      })
    ).rejects.toThrow('no signed stable release was found')
    expect(readlinkSync(link)).toBe(before)
  })

  const untrusted: Array<[string, { assetUrl?: string; unlisted?: boolean }]> = [
    [
      'a descriptor whose archive is outside the feed',
      {
        assetUrl: `https://github.com/${REPOSITORY}/releases/download/v0.113.0/adea-cli-v0.113.0-${PLATFORM}.tar.gz`,
      },
    ],
    ['a descriptor the release does not list', { unlisted: true }],
  ]
  for (const [name, fixture] of untrusted)
    test(`refuses ${name}`, async () => {
      const { keys, privateKey } = keyPair()
      const server = releaseServer({
        version: '0.113.0',
        archive: buildArchive('0.113.0'),
        privateKey,
        ...fixture,
      })
      const { install, link } = installed()
      const before = readlinkSync(link)
      await expect(
        updateCli({
          currentVersion: '0.112.0',
          channel: 'stable',
          platform: PLATFORM,
          install,
          keys,
          fetchImpl: server.fetch,
        })
      ).rejects.toThrow('no signed stable release was found')
      expect(readlinkSync(link)).toBe(before)
      expect(server.requests.some((url) => url.endsWith('.tar.gz'))).toBe(false)
    })

  const refusals: Array<[string, ReleaseFixture & { badDigest?: boolean }, string]> = [
    ['an archive that differs from its signed digest', { badDigest: true }, 'verification failed'],
    [
      'a release whose files differ from its manifest',
      { tamper: (root) => writeFileSync(join(root, 'lib', 'adea.js'), '// changed\n') },
      'differs from its manifest',
    ],
    [
      'an archive with an entry outside its release directory',
      { stray: true },
      'outside its release directory',
    ],
    [
      'a release that holds a symbolic link',
      {
        tamper: (root) => {
          symlinkSync('/etc/passwd', join(root, 'lib', 'link'))
        },
      },
      'not a file or directory',
    ],
    ['a release that does not run here', { reports: '0.0.1' }, 'does not run on this machine'],
  ]
  for (const [name, fixture, message] of refusals)
    test(`refuses ${name} and leaves the install as it was`, async () => {
      const { keys, privateKey } = keyPair()
      const archive = buildArchive('0.113.0', fixture)
      const server = releaseServer({
        version: '0.113.0',
        archive,
        privateKey,
        ...(fixture.badDigest ? { signedDigest: 'c'.repeat(64) } : {}),
      })
      const { install, link } = installed()
      const before = readlinkSync(link)
      const releases = readdirSync(install.releasesDir).toSorted()
      await expect(
        updateCli({
          currentVersion: '0.112.0',
          channel: 'stable',
          platform: PLATFORM,
          install,
          keys,
          fetchImpl: server.fetch,
        })
      ).rejects.toThrow(message)
      expect(readlinkSync(link)).toBe(before)
      expect(readdirSync(install.releasesDir).toSorted()).toEqual(releases)
    })

  test('leaves a PATH entry the installer did not make and says where the new release is', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey,
    })
    const { install, link } = installed()
    rmSync(link)
    writeFileSync(link, '#!/bin/sh\necho mine\n')
    const result = await updateCli({
      currentVersion: '0.112.0',
      channel: 'stable',
      platform: PLATFORM,
      install,
      keys,
      fetchImpl: server.fetch,
    })
    expect(result.status === 'updated' && result.linked).toBe(false)
    expect(lstatSync(link).isSymbolicLink()).toBe(false)
    expect(readFileSync(link, 'utf8')).toContain('mine')
  })

  test('a checkout run can check but not replace itself', async () => {
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: '0.113.0',
      archive: buildArchive('0.113.0'),
      privateKey,
    })
    await expect(
      updateCli({
        currentVersion: '0.112.0',
        channel: 'stable',
        platform: PLATFORM,
        install: null,
        keys,
        fetchImpl: server.fetch,
      })
    ).rejects.toThrow('runs from a checkout')
  })

  test('adea update reports the update, remembers --channel and names a service still on the old release', async () => {
    // runCli reads the real package version, unlike the injected updateCli tests.
    // Always offer a genuinely newer fixture when the package version advances.
    const [major, minor, patch] = CLI_VERSION.split('-')[0]!.split('.').map(Number)
    const nextVersion = `${major}.${minor}.${patch! + 1}`
    const { keys, privateKey } = keyPair()
    const server = releaseServer({
      version: nextVersion,
      archive: buildArchive(nextVersion),
      privateKey,
    })
    const { base, entryDir, environment } = installed(CLI_VERSION)
    const dataDir = join(base, 'data')
    const home = join(base, 'home')
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(join(home, '.config', 'systemd', 'user', 'adea.service'), '[Service]\n')
    const out: string[] = []
    const err: string[] = []
    const io: CliIo = {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: { ...environment, ADEA_DATA_DIR: dataDir },
      entryDir,
      home,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: server.fetch,
      updateKeys: keys,
    }
    expect(await runCli(['update', '--channel', 'stable'], io)).toBe(0)
    expect(out.join('\n')).toContain(`to ${nextVersion}`)
    expect(out.join('\n')).toContain(`Run adea service install to move it to ${nextVersion}`)
    expect(readCliConfig(dataDir).updateChannel).toBe('stable')
    expect(existsSync(join(base, 'releases', `adea-cli-v${nextVersion}-${PLATFORM}`))).toBe(true)
  })
})

describe('adea update policy', () => {
  test('trusts only the dev.adea.cli identity in this repository, for one channel and platform', () => {
    const trust = cliUpdateTrust('macos-arm64', 'daily', { k: 'AAAA' })
    expect(trust).toMatchObject({
      appId: 'dev.adea.cli',
      repository: REPOSITORY,
      channel: 'daily',
      platform: 'darwin',
      arch: 'arm64',
      feed: 'https://adea.dev/releases/adea/',
    })
    expect([...trust.keys]).toEqual([['k', 'AAAA']])
    // The shipped policy uses the desktop release key.
    expect([...cliUpdateTrust('linux-x64', 'stable').keys.keys()]).toEqual(['adea-desktop-2026b'])
    expect(cliDiscoveryName('daily', 'windows-x64')).toBe('cli-daily-windows-x64.json')
  })

  test('moves an old dev build to daily, follows stable otherwise, and takes only known channels', () => {
    expect(defaultUpdateChannel('0.113.0-dev.4')).toBe('daily')
    expect(defaultUpdateChannel('0.113.0')).toBe('stable')
    expect(parseCliUpdateChannel('daily')).toBe('daily')
    expect(parseCliUpdateChannel(undefined)).toBeUndefined()
    expect(() => parseCliUpdateChannel('beta')).toThrow('--channel')
    expect(() => parseCliUpdateChannel('dev')).toThrow('--channel')
  })

  test('a stored dev channel choice reads as daily, and an unknown one as no choice', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-cli-channel-'))
    try {
      mkdirSync(join(dataDir, 'cli'), { recursive: true })
      const stored = (updateChannel: string) =>
        writeFileSync(join(dataDir, 'cli', 'config.json'), JSON.stringify({ updateChannel }))
      stored('dev')
      expect(readCliConfig(dataDir).updateChannel).toBe('daily')
      stored('stable')
      expect(readCliConfig(dataDir).updateChannel).toBe('stable')
      stored('beta')
      expect(readCliConfig(dataDir).updateChannel).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('has a release only for the published platforms', () => {
    expect(cliPlatform('linux', 'x64')).toBe('linux-x64')
    expect(cliPlatform('darwin', 'arm64')).toBe('macos-arm64')
    expect(cliPlatform('win32', 'x64')).toBe('windows-x64')
    expect(cliPlatform('linux', 'arm64')).toBeNull()
    expect(cliPlatform('darwin', 'x64')).toBeNull()
  })

  test('finds only an install-script layout', () => {
    const environment = { ADEA_BIN_DIR: '/opt/bin' }
    expect(
      locateCliInstall('/data/releases/adea-cli-v0.112.0-linux-x64/lib', {
        platform: 'linux-x64',
        environment,
      })
    ).toEqual({
      platform: 'linux-x64',
      releasesDir: '/data/releases',
      current: 'adea-cli-v0.112.0-linux-x64',
      link: { kind: 'symlink', path: '/opt/bin/adea' },
    })
    expect(
      locateCliInstall('/repo/apps/desktop/shell/src/cli', { platform: 'linux-x64', environment })
    ).toBeNull()
    expect(
      locateCliInstall('/data/releases/adea-cli-v0.112.0-macos-arm64/lib', {
        platform: 'linux-x64',
        environment,
      })
    ).toBeNull()
  })

  test('accepts archive listings only under the one release root and of files and directories', () => {
    const root = 'adea-cli-v1.0.0-linux-x64'
    expect(checkArchiveListing(`${root}/\n${root}/bin/\n${root}/bin/adea\n`, root)).toBe(true)
    expect(checkArchiveListing(`${root}/../evil\n`, root)).toBe(false)
    expect(checkArchiveListing(`/etc/passwd\n`, root)).toBe(false)
    expect(checkArchiveListing(`other/bin/adea\n`, root)).toBe(false)
    expect(checkArchiveListing(`${root}\\bin\\adea\n`, root)).toBe(false)
    expect(checkArchiveListing('', root)).toBe(false)
    expect(checkArchiveTypes('drwxr-xr-x 0 a b 0 x/\n-rwxr-xr-x 0 a b 9 x/bin/adea\n')).toBe(true)
    expect(checkArchiveTypes('lrwxrwxrwx 0 a b 0 x/link -> /etc\n')).toBe(false)
    expect(checkArchiveTypes('hrw-r--r-- 0 a b 0 x/hard link to x/a\n')).toBe(false)
  })
})
