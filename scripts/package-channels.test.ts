import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHANNEL_IDS,
  checkPolicies,
  liveCommands,
  loadPolicies,
  publishTap,
  stage,
} from './package-channels'

const scratches: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-package-channels-'))
  scratches.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const clone = <T>(value: T): T => structuredClone(value)

test('the channel policies agree with each other and with release-config', async () => {
  const policies = await loadPolicies()
  expect(checkPolicies(policies)).toEqual([])
  expect(policies.rollout.channels.map((channel) => channel.id)).toEqual([...CHANNEL_IDS])
})

test('every channel leaves upgrades to its package manager and public catalogs follow Stable', async () => {
  const { rollout } = await loadPolicies()
  for (const channel of rollout.channels) expect(channel.updates).toBe('manager')
  for (const id of ['homebrew', 'winget'])
    expect(rollout.channels.find((channel) => channel.id === id)?.track).toBe('stable')
})

test('no channel is live before its inputs exist, so the download page shows only direct downloads', async () => {
  const { rollout } = await loadPolicies()
  expect(liveCommands(rollout)).toEqual([])
  for (const channel of rollout.channels) expect(channel.waitingOn.length).toBeGreaterThan(0)
})

test('a live channel must pin the key its commands verify, and then shows it', async () => {
  const policies = await loadPolicies()
  const apt = policies.rollout.channels.find((channel) => channel.id === 'apt')!
  apt.state = 'live'
  apt.waitingOn = []
  expect(checkPolicies(policies)).toContain(
    'apt: a live channel must pin the key fingerprint its commands verify'
  )
  apt.keyFingerprint = 'A'.repeat(40)
  expect(checkPolicies(policies)).toEqual([])
  const [live] = liveCommands(policies.rollout)
  expect(live?.id).toBe('apt')
  expect(live?.setup.join('\n')).toContain(`fpr:::::::::${'A'.repeat(40)}:`)
  expect(JSON.stringify(live)).not.toContain('{fingerprint}')
})

test('the check rejects drift between the policies', async () => {
  const base = await loadPolicies()
  const cases: Array<[(p: typeof base) => void, string]> = [
    [
      (p) => void (p.rollout.channels[0]!.track = 'daily'),
      'homebrew: public catalogs follow Stable',
    ],
    [
      (p) => void (p.catalog.winget!.artifact = 'Adea-{tag}-other.zip'),
      'winget: asset differs from stable-catalog.json',
    ],
    [
      (p) => void (p.apt.packageName = 'adea-desktop'),
      'apt: package name differs between package-channels and apt-repository',
    ],
    [
      (p) => void (p.rollout.channels[2]!.install = 'curl http://adea.dev | sh'),
      'apt: commands must use HTTPS',
    ],
    [
      (p) => void ((p.release.archPackage as { channel: string }).channel = 'stable'),
      'pacman: track differs from archPackage.channel',
    ],
    [
      (p) => void (p.rollout.channels[1]!.updates = 'app' as 'manager'),
      'winget: the package manager must own upgrades',
    ],
    [
      (p) => void (p.rollout.channels[5]!.waitingOn = []),
      'rpm: a channel that is not live must say what it is waiting on',
    ],
    [
      (p) => void (p.policy.appId = 'dev.adea.other'),
      'package-channels.json: appId differs from release-config',
    ],
  ]
  for (const [mutate, problem] of cases) {
    const policies = clone(base)
    mutate(policies)
    expect(checkPolicies(policies)).toContain(problem)
  }
})

function feedFixture(tamper = false) {
  const dir = scratch()
  const feed = join(dir, 'feed')
  const tag = 'v1.2.3'
  mkdirSync(join(feed, tag), { recursive: true })
  mkdirSync(join(feed, 'channels'))
  const files = {
    [`Adea-${tag}-macos-arm64.dmg`]: Buffer.from('dmg bytes'),
    [`Adea-${tag}-windows-x64-Setup.zip`]: Buffer.from('zip bytes'),
    [`Adea-${tag}-linux-x64.deb`]: Buffer.from('deb bytes'),
  }
  const assets = Object.entries(files).map(([name, bytes]) => {
    writeFileSync(join(feed, tag, name), tamper ? Buffer.from('changed!!') : bytes)
    return { name, size: bytes.length, sha256: sha256(bytes) }
  })
  const release = { tag, channel: 'daily', publishedAt: '2026-11-27T00:00:00Z', assets }
  writeFileSync(join(feed, tag, 'release.json'), JSON.stringify(release))
  writeFileSync(
    join(feed, 'channels/stable.json'),
    JSON.stringify({ ...release, channel: 'stable' })
  )
  const receipts = join(dir, 'receipts')
  mkdirSync(receipts)
  const sourceSha = 'b'.repeat(40)
  writeFileSync(
    join(receipts, 'homebrew.json'),
    JSON.stringify({
      schema: 'stable-catalog.v1',
      channel: 'homebrew',
      tag,
      sourceSha,
      asset: assets[0],
      platform: 'macos-arm64',
      freshInstall: true,
      launch: true,
      upgrade: true,
      profileRetained: true,
      managerOwnsUpdates: true,
      developerId: true,
      notarized: true,
    })
  )
  return { dir, feed, tag, receipts, sourceSha }
}

test('stage generates the cask from the exact Stable release and reports every other channel', async () => {
  const { dir, feed, tag, receipts, sourceSha } = feedFixture()
  const out = join(dir, 'out')
  const summary = await stage(
    { tag, out, phase: 'published-stable', feed, receipts },
    { SOURCE_SHA: sourceSha }
  )
  const status = Object.fromEntries(summary.channels.map((row) => [row.id, row.status]))
  expect(status).toEqual({
    homebrew: 'staged',
    winget: 'skipped',
    apt: 'skipped',
    pacman: 'skipped',
    aur: 'skipped',
    rpm: 'deferred',
    flatpak: 'deferred',
  })
  expect(summary.channels.find((row) => row.id === 'winget')?.reason).toBe(
    'no native qualification receipt'
  )
  expect(summary.channels.find((row) => row.id === 'apt')?.reason).toBe('no packaging signing key')
  const cask = readFileSync(join(out, 'homebrew/Casks/adea.rb'), 'utf8')
  expect(cask).toContain('version "1.2.3"')
  expect(cask).toContain(`sha256 "${sha256(Buffer.from('dmg bytes'))}"`)
  expect(cask).toContain('url "https://adea.dev/releases/adea/v1.2.3/Adea-v1.2.3-macos-arm64.dmg"')
  expect(JSON.parse(readFileSync(join(out, 'channels.json'), 'utf8')).schema).toBe(
    'adea-channel-stage/v1'
  )
})

test('stage fails a channel whose fetched bytes differ from the manifest, and nothing is written', async () => {
  const { dir, feed, tag, receipts, sourceSha } = feedFixture(true)
  const out = join(dir, 'out')
  const summary = await stage(
    { tag, out, phase: 'preflight', feed, receipts },
    { SOURCE_SHA: sourceSha }
  )
  const homebrew = summary.channels.find((row) => row.id === 'homebrew')!
  expect(homebrew.status).toBe('failed')
  expect(homebrew.reason).toContain('differs from the release manifest')
  expect(existsSync(join(out, 'homebrew'))).toBe(false)
})

test('stage refuses a Stable pointer at another tag, a bad tag and an existing output', async () => {
  const { dir, feed, tag } = feedFixture()
  const pointer = join(feed, 'channels/stable.json')
  writeFileSync(pointer, JSON.stringify({ tag: 'v1.2.2', channel: 'stable', assets: [] }))
  await expect(
    stage({ tag, out: join(dir, 'a'), phase: 'published-stable', feed }, {})
  ).rejects.toThrow('Stable is v1.2.2, not v1.2.3')
  await expect(
    stage({ tag: '1.2.3', out: join(dir, 'b'), phase: 'preflight', feed }, {})
  ).rejects.toThrow()
  mkdirSync(join(dir, 'c'))
  await expect(stage({ tag, out: join(dir, 'c'), phase: 'preflight', feed }, {})).rejects.toThrow()
})

test('the tap publisher does nothing while Homebrew is not live', async () => {
  expect(
    await publishTap(scratch(), { ADEA_CHANNELS_PUBLISH: '1', HOMEBREW_TAP_TOKEN: 'x' })
  ).toEqual({
    status: 'skipped',
    reason: 'Homebrew is not live',
  })
})
