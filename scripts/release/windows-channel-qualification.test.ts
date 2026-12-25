import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasPlanner, stage } from './package-channels.ts'
import {
  acceptReceipt,
  ARTIFACT_PREFIX,
  assetOf,
  MIRROR,
  type Observed,
  pickArtifact,
  previousTag,
  scoopReceipt,
  version,
  wingetReceipt,
} from './windows-channel-qualification.ts'

const root = join(import.meta.dir, '../..')
const url = (id: number) => `https://api.github.com/repos/${MIRROR}/actions/artifacts/${id}/zip`
const tag = 'v0.167.0'
const exe = { name: `Adea-${tag}-windows-x64-Setup.exe`, size: 10, sha256: 'a'.repeat(64) }
const zst = { name: `Adea-${tag}-windows-x64.tar.zst`, size: 20, sha256: 'b'.repeat(64) }
const plan = { tag, sourceSha: 'c'.repeat(40), winget: exe, scoop: zst }
const allGood: Observed = {
  host: 'GitHub-hosted windows-2025 runner: Microsoft Windows Server 2025 Datacenter build 26100',
  windowsBuild: 26100,
  scoop: { installed: true, shim: true, managerMarker: true, uninstalled: true },
  winget: {
    freshInstall: true,
    launch: true,
    upgrade: true,
    profileRetained: true,
    managerOwnsUpdates: true,
    unattended: true,
    uninstall: true,
    authenticode: false,
  },
}

test('release tags compare as versions and the upgrade run starts from the newest older one', () => {
  expect(version('v0.167.0')).toEqual([0, 167, 0])
  expect(version('0.167.0')).toBeUndefined()
  const ledger = {
    releases: [
      { tag: 'v0.99.9' },
      { tag: 'v0.166.2' },
      { tag: 'v0.167.0' },
      { tag: 'v0.168.0' },
      {},
    ],
  }
  expect(previousTag(ledger, tag)).toBe('v0.166.2')
  expect(previousTag(ledger, 'v0.99.9')).toBeUndefined()
  expect(previousTag(null, tag)).toBeUndefined()
})

test('a release asset must be listed exactly once with a size and digest', () => {
  expect(assetOf({ tag, assets: [exe, zst] }, exe.name)).toEqual(exe)
  expect(() => assetOf({ tag, assets: [exe, exe] }, exe.name)).toThrow('exactly one')
  expect(() => assetOf({ tag, assets: [{ ...exe, sha256: 'x' }] }, exe.name)).toThrow()
  expect(() => assetOf({ tag, assets: [] }, exe.name)).toThrow()
})

test('an unsigned Windows run on Server 2025 makes passing Scoop and WinGet receipts', () => {
  const scoop = scoopReceipt(plan, allGood)
  expect(scoop).toMatchObject({ tag, passed: true, asset: zst })
  const winget = wingetReceipt(plan, allGood)
  expect(winget).toMatchObject({
    schema: 'stable-catalog.v1',
    channel: 'winget',
    platform: 'windows-x64',
    sourceSha: plan.sourceSha,
    asset: exe,
    windows11: true,
    authenticode: false,
  })
  // Windows 10 is never claimed, and the host is stated in the receipt.
  expect('windows10' in winget).toBeFalse()
  expect(winget.host).toContain('windows-2025')
  // No silent flags: the catalog writes the standalone Setup.exe's package-manager switch itself.
  expect('silent' in winget).toBeFalse()
})

test('every failed check is recorded as false, never as passing', () => {
  const failed = structuredClone(allGood)
  failed.scoop.uninstalled = false
  expect(scoopReceipt(plan, failed).passed).toBeFalse()
  const noUpgrade = structuredClone(allGood)
  noUpgrade.winget.upgrade = null
  noUpgrade.winget.profileRetained = null
  expect(wingetReceipt(plan, noUpgrade)).toMatchObject({ upgrade: false, profileRetained: false })
  const old = structuredClone(allGood)
  old.windowsBuild = 19045
  expect(wingetReceipt(plan, old).windows11).toBeFalse()
})

test('only the newest unexpired artifact for exactly this tag on the mirror is fetched', () => {
  const row = (id: number, name: string, created: string, expired = false) => ({
    id,
    name,
    expired,
    created_at: created,
    archive_download_url: url(id),
    workflow_run: { id, repository_id: 7, head_repository_id: 7 },
  })
  const listing = {
    artifacts: [
      row(1, ARTIFACT_PREFIX + tag, '2026-12-20T01:00:00Z'),
      row(2, ARTIFACT_PREFIX + tag, '2026-12-21T01:00:00Z'),
      row(3, ARTIFACT_PREFIX + tag, '2026-12-22T01:00:00Z', true),
      row(4, `${ARTIFACT_PREFIX}v0.167.01`, '2026-12-23T01:00:00Z'),
      {
        ...row(5, ARTIFACT_PREFIX + tag, '2026-12-24T01:00:00Z'),
        archive_download_url: 'https://example.com/x',
      },
      {
        ...row(6, ARTIFACT_PREFIX + tag, '2026-12-25T01:00:00Z'),
        workflow_run: { id: 6, repository_id: 7, head_repository_id: 8 },
      },
      { ...row(7, ARTIFACT_PREFIX + tag, '2026-12-26T01:00:00Z'), workflow_run: undefined },
    ],
  }
  expect(pickArtifact(listing, tag)).toEqual({ id: 2, url: url(2) })
  expect(pickArtifact({ artifacts: [] }, tag)).toBeUndefined()
  expect(pickArtifact(null, tag)).toBeUndefined()
})

test('a downloaded receipt is kept only for its own channel and tag', () => {
  expect(acceptReceipt('scoop.json', scoopReceipt(plan, allGood), tag)).toBeTrue()
  expect(acceptReceipt('winget.json', wingetReceipt(plan, allGood), tag)).toBeTrue()
  expect(acceptReceipt('winget.json', scoopReceipt(plan, allGood), tag)).toBeFalse()
  expect(acceptReceipt('scoop.json', scoopReceipt(plan, allGood), 'v0.166.0')).toBeFalse()
  expect(acceptReceipt('other.json', { tag }, tag)).toBeFalse()
})

test('the qualification workflow runs on the free hosted Windows runner and needs no signing input', () => {
  const workflow = readFileSync(
    join(root, '.github/workflows/windows-channel-qualification.yml'),
    'utf8'
  )
  expect(workflow).toContain('runs-on: windows-2025')
  expect(workflow).toContain('windows-channel-qualification.ts run')
  expect(workflow).toContain(`name: ${ARTIFACT_PREFIX}`)
  expect(workflow).not.toMatch(/secrets\.|WINDOWS_SIGNING|AZURE_/)
  expect(workflow).toContain('contents: read')
})

const scratches: string[] = []
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test.skipIf(!hasPlanner())(
  'stage takes both receipts this run writes for an unsigned release and stages Scoop and WinGet',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'windows-channels-'))
    scratches.push(dir)
    const feed = join(dir, 'feed')
    const stableTag = 'v1.2.3'
    mkdirSync(join(feed, stableTag), { recursive: true })
    mkdirSync(join(feed, 'channels'))
    const names = [
      'macos-arm64.dmg',
      'windows-x64-Setup.exe',
      'windows-x64-Setup.zip',
      'linux-x64.deb',
      'linux-x64.AppImage',
      'windows-x64.tar.zst',
    ].map((suffix) => `Adea-${stableTag}-${suffix}`)
    const assets = names.map((name) => {
      const bytes = Buffer.from(`${name} bytes`)
      writeFileSync(join(feed, stableTag, name), bytes)
      return { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
    const release = {
      tag: stableTag,
      channel: 'stable',
      publishedAt: '2026-12-20T00:00:00Z',
      assets,
    }
    writeFileSync(join(feed, stableTag, 'release.json'), JSON.stringify(release))
    writeFileSync(join(feed, 'channels/stable.json'), JSON.stringify(release))
    const sourceSha = 'd'.repeat(40)
    const run = {
      tag: stableTag,
      sourceSha,
      winget: assetOf(release, names[1]!),
      scoop: assetOf(release, names[5]!),
    }
    const receipts = join(dir, 'receipts')
    mkdirSync(receipts)
    writeFileSync(join(receipts, 'scoop.json'), JSON.stringify(scoopReceipt(run, allGood)))
    writeFileSync(join(receipts, 'winget.json'), JSON.stringify(wingetReceipt(run, allGood)))
    const out = join(dir, 'out')
    const summary = await stage(
      { tag: stableTag, out, phase: 'published-stable', feed, receipts },
      {},
      async () => Response.json({ name: stableTag, protected: true, commit: { id: sourceSha } })
    )
    const row = (id: string) => summary.channels.find((r) => r.id === id)
    expect(row('scoop')?.status).toBe('staged')
    expect(row('winget')?.status).toBe('staged')
    const installer = readFileSync(
      join(out, 'winget/manifests/a/Adea/Adea/1.2.3/Adea.Adea.installer.yaml'),
      'utf8'
    )
    expect(installer).toContain('InstallerType: exe')
    expect(installer).toContain('Silent: "--package-manager=winget"')
    expect(installer).toContain(`InstallerSha256: ${run.winget.sha256.toUpperCase()}`)
  }
)
