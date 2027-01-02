import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  CHANNEL_IDS,
  checkPolicies,
  hasPlanner,
  liveCommands,
  loadPolicies,
  main,
  publishPlan,
  publishScoop,
  publishTap,
  publishWinget,
  rehearse,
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

test('the Linux repositories, Scoop and WinGet are live; every other channel still waits on its inputs', async () => {
  const { rollout } = await loadPolicies()
  expect(liveCommands(rollout).map((row) => row.id)).toEqual([
    'winget',
    'apt',
    'pacman',
    'rpm',
    'flatpak',
    'scoop',
  ])
  for (const channel of rollout.channels)
    if (channel.state === 'live') expect(channel.waitingOn).toEqual([])
    else expect(channel.waitingOn.length).toBeGreaterThan(0)
})

test('closing a Windows channel removes its commands even when its recipe is complete', async () => {
  const { rollout } = await loadPolicies()
  rollout.channels = rollout.channels.filter((row) => ['winget', 'scoop'].includes(row.id))
  const winget = rollout.channels.find((row) => row.id === 'winget')!
  const scoop = rollout.channels.find((row) => row.id === 'scoop')!
  expect(liveCommands(rollout).find((row) => row.id === 'winget')?.upgrade).toBe(
    'winget upgrade --exact --id Adea.Adea'
  )
  winget.state = 'staged'
  winget.waitingOn = ['catalog review']
  expect(liveCommands(rollout).map((row) => row.upgrade)).toEqual(['scoop update adea'])
  scoop.state = 'staged'
  scoop.waitingOn = ['bucket publication']
  expect(liveCommands(rollout)).toEqual([])
})

test('a live channel must pin the key its commands verify, and then shows it', async () => {
  const policies = await loadPolicies()
  const apt = policies.rollout.channels.find((channel) => channel.id === 'apt')!
  apt.state = 'live'
  apt.waitingOn = []
  apt.keyFingerprint = null
  expect(checkPolicies(policies)).toContain(
    'apt: a live channel must pin the key fingerprint its commands verify'
  )
  apt.keyFingerprint = 'A'.repeat(40)
  expect(checkPolicies(policies)).toEqual([])
  const live = liveCommands(policies.rollout).find((row) => row.id === 'apt')
  expect(live?.id).toBe('apt')
  expect(live?.setup.join('\n')).toContain(`fpr:::::::::${'A'.repeat(40)}:`)
  expect(live).toMatchObject({
    install: 'sudo apt install adea-desktop',
    upgrade: 'sudo apt update && sudo apt install --only-upgrade adea-desktop',
    uninstall: 'sudo apt remove adea-desktop',
  })
  expect(JSON.stringify(live)).not.toContain('{fingerprint}')
})

test('setup trusts a downloaded key only when it is the pinned key alone', async () => {
  const { rollout } = await loadPolicies()
  const work = mkdtempSync(join(tmpdir(), 'adea-key-setup-'))
  try {
    const tools = join(work, 'tools')
    const temporary = join(work, 'tmp')
    mkdirSync(tools)
    mkdirSync(temporary)
    const stand = { curl: 'exit 0', gpg: `printf '%s\\n' "$LISTING"`, sudo: 'echo trusted' }
    for (const [name, body] of Object.entries(stand))
      writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    // People paste these into the shell they use; fish refuses a plain assignment.
    const shells = ['sh', 'bash', 'zsh', 'fish'].filter((shell) => Bun.which(shell))
    for (const id of ['apt', 'pacman', 'rpm']) {
      const channel = rollout.channels.find((row) => row.id === id)!
      const command = channel.setup
        .find((line) => line.includes('--show-keys'))!
        .replaceAll('{fingerprint}', channel.keyFingerprint!)
      expect(command).toStartWith("sh -c '")
      const pinned = `fpr:::::::::${channel.keyFingerprint}:`
      const other = `fpr:::::::::${'B'.repeat(40)}:`
      for (const shell of shells) {
        const trusts = (...listing: string[]) => {
          const run = Bun.spawnSync([shell, '-c', command], {
            env: {
              PATH: `${tools}:${process.env.PATH}`,
              HOME: work,
              TMPDIR: temporary,
              LISTING: listing.join('\n'),
            },
          })
          expect(readdirSync(temporary)).toEqual([])
          return run.stdout.toString().includes('trusted')
        }
        expect(trusts('pub:u:', pinned, 'sub:u:', other)).toBe(true)
        expect(trusts('pub:u:', other)).toBe(false)
        expect(trusts('pub:u:', pinned, 'pub:u:', other)).toBe(false)
        // The pinned fingerprint on a subkey of another key.
        expect(trusts('pub:u:', other, 'sub:u:', pinned)).toBe(false)
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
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
      (p) => void (p.apt.packageName = 'adea'),
      'apt: package name differs between package-channels and apt-repository',
    ],
    [
      (p) => void (p.rollout.channels[2]!.install = 'curl http://adea.dev | sh'),
      'apt: commands must use HTTPS',
    ],
    [
      (p) => void ((p.release.archPackage as { channel: string }).channel = 'daily'),
      'pacman: track differs from archPackage.channel',
    ],
    [
      (p) => void (p.rollout.channels[1]!.updates = 'app' as 'manager'),
      'winget: the package manager must own upgrades',
    ],
    [
      (p) => void (p.rollout.channels[5]!.state = 'staged'),
      'rpm: a channel that is not live must say what it is waiting on',
    ],
    [
      (p) => void (p.policy.appId = 'dev.adea.other'),
      'package-channels.json: appId differs from release-config',
    ],
    [(p) => void (p.policy.schema = 'other'), 'package-channels.json: unknown schema'],
    [
      (p) =>
        void ((p.policy.channels as Record<string, { tap: string }>).homebrew.tap =
          'adea-ai/misc/homebrew-tap'),
      'homebrew: package-channels tap must be <owner>/homebrew-<name>, not adea-ai/misc/homebrew-tap',
    ],
    [
      (p) =>
        void (p.rollout.channels[0]!.setup = ['brew tap adea-ai/other https://example.invalid']),
      'homebrew: setup must tap adea-ai/tap from the repository',
    ],
    [
      (p) => void (p.rollout.channels[0]!.install = 'brew install --cask adea-ai/other/adea'),
      'homebrew: install must name the cask adea-ai/tap/adea',
    ],
    [
      (p) => void (p.rollout.feed = 'https://example.invalid/'),
      'feed base differs between rollout, policy and release-config',
    ],
    [
      (p) => void (p.rollout.channels[1]!.id = 'homebrew'),
      'channel-rollout.json: unknown or duplicate channel',
    ],
    [
      (p) => void (p.rollout.channels[5]!.asset = 'adea.rpm'),
      'rpm: asset must match Adea-{tag}-<format>',
    ],
    [
      (p) => void (p.rollout.channels[5]!.keyFingerprint = 'abc'),
      'rpm: keyFingerprint must be 40 upper-case hex',
    ],
    [
      (p) => void (p.rollout.channels[5]!.waitingOn = ['a receipt']),
      'rpm: a live channel cannot still be waiting on inputs',
    ],
    [
      (p) =>
        void ((p.policy.channels as Record<string, { artifact: string }>).rpm!.artifact =
          'Adea-{tag}-other.rpm'),
      'rpm: asset differs from package-channels.json',
    ],
    [
      (p) => void ((p.policy.channels as Record<string, { suite: string }>).apt!.suite = 'daily'),
      'apt: suite differs from the rollout track',
    ],
    [
      (p) =>
        void ((p.release.archPackage as { repository: { base: string } }).repository.base =
          'https://example.invalid/arch/'),
      'pacman: repository differs from archPackage.repository.base',
    ],
    [
      (p) => void (p.rollout.channels[3]!.keyFingerprint = 'C'.repeat(40)),
      'pacman: keyFingerprint differs from archPackage.repository.keyFingerprint',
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
  let requests = 0
  const summary = await stage(
    { tag, out, phase: 'published-stable', feed, receipts },
    { CI_COMMIT_SHA: 'a'.repeat(40), SOURCE_SHA: 'c'.repeat(40) },
    async (url, init) => {
      requests += 1
      expect(url.href).toBe(
        `https://gitlab.com/api/v4/projects/adea-ai%2Fade%2Fadea/repository/tags/${tag}`
      )
      expect(init.redirect).toBe('error')
      return Response.json({ name: tag, protected: true, commit: { id: sourceSha } })
    }
  )
  expect(requests).toBe(1)
  expect(summary.catalogSourceSha).toBe(sourceSha)
  const status = Object.fromEntries(summary.channels.map((row) => [row.id, row.status]))
  expect(status).toEqual({
    homebrew: 'staged',
    winget: 'skipped',
    apt: 'skipped',
    pacman: 'skipped',
    aur: 'skipped',
    rpm: 'skipped',
    flatpak: 'skipped',
    scoop: 'skipped',
  })
  expect(summary.channels.find((row) => row.id === 'scoop')?.reason).toBe(
    `Adea-${tag}-windows-x64.tar.zst is not in the release`
  )
  expect(summary.channels.find((row) => row.id === 'winget')?.reason).toBe(
    `Adea-${tag}-windows-x64-Setup.exe is not in the release`
  )
  expect(summary.channels.find((row) => row.id === 'apt')?.reason).toBe('no packaging signing key')
  const cask = readFileSync(join(out, 'homebrew/Casks/adea.rb'), 'utf8')
  expect(cask).toContain('version "1.2.3"')
  expect(cask).toContain(`sha256 "${sha256(Buffer.from('dmg bytes'))}"`)
  expect(cask).toContain('url "https://adea.dev/releases/adea/v1.2.3/Adea-v1.2.3-macos-arm64.dmg"')
  expect(JSON.parse(readFileSync(join(out, 'channels.json'), 'utf8')).schema).toBe(
    'framework/channel-stage/v1'
  )
})

test('stage refuses a Stable catalog receipt for a checkout other than its protected tag', async () => {
  const { dir, feed, tag, receipts, sourceSha } = feedFixture()
  const out = join(dir, 'out')
  const summary = await stage(
    { tag, out, phase: 'published-stable', feed, receipts },
    { CI_COMMIT_SHA: sourceSha, SOURCE_SHA: sourceSha },
    async () => Response.json({ name: tag, protected: true, commit: { id: 'a'.repeat(40) } })
  )
  expect(summary.channels.find((row) => row.id === 'homebrew')).toMatchObject({
    status: 'failed',
    reason: expect.stringContaining('Receipt source differs from the protected candidate source'),
  })
  expect(existsSync(join(out, 'homebrew'))).toBe(false)
})

test('stage refuses an absent, wrong, or unprotected Stable tag before producing catalog files', async () => {
  const { dir, feed, tag, receipts, sourceSha } = feedFixture()
  const out = join(dir, 'out')
  for (const fetchTag of [
    async () => new Response('', { status: 404 }),
    async () => Response.json({ name: 'v1.2.2', protected: true, commit: { id: sourceSha } }),
    async () => Response.json({ name: tag, protected: false, commit: { id: sourceSha } }),
    async () => Response.json({ name: tag, protected: true, commit: { id: 'main' } }),
  ]) {
    await expect(
      stage({ tag, out, phase: 'published-stable', feed, receipts }, {}, fetchTag)
    ).rejects.toThrow(`Could not verify the protected release tag ${tag}`)
    expect(existsSync(out)).toBe(false)
  }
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

test('stage refuses a manifest for another tag and skips a channel whose asset is not released', async () => {
  const { dir, feed, tag } = feedFixture()
  const manifestPath = join(feed, tag, 'release.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, tag: 'v1.2.2' }))
  await expect(stage({ tag, out: join(dir, 'a'), phase: 'preflight', feed }, {})).rejects.toThrow(
    'release.json does not describe the requested tag'
  )
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      assets: manifest.assets.filter((row: { name: string }) => !row.name.endsWith('.deb')),
    })
  )
  const summary = await stage({ tag, out: join(dir, 'b'), phase: 'preflight', feed }, {})
  expect(summary.channels.find((row) => row.id === 'apt')).toMatchObject({
    status: 'skipped',
    reason: `Adea-${tag}-linux-x64.deb is not in the release`,
  })
  expect(summary.channels.find((row) => row.id === 'homebrew')?.reason).toBe(
    'no native qualification receipt'
  )
})

test('stage fails the APT channel for a malformed fingerprint or a key gpg cannot import', async () => {
  const { dir, feed, tag } = feedFixture()
  const apt = async (out: string, fingerprint: string) =>
    (
      await stage(
        { tag, out: join(dir, out), phase: 'preflight', feed },
        {
          ADEA_PACKAGING_GPG_KEY_B64: Buffer.from('not a key').toString('base64'),
          ADEA_PACKAGING_KEY_FINGERPRINT: fingerprint,
        }
      )
    ).channels.find((row) => row.id === 'apt')
  expect(await apt('a', 'abc')).toMatchObject({
    status: 'failed',
    reason: 'ADEA_PACKAGING_KEY_FINGERPRINT is not 40 hex',
  })
  expect(await apt('b', 'A'.repeat(40))).toMatchObject({
    status: 'failed',
    reason: 'could not import the packaging key',
  })
  expect(existsSync(join(dir, 'b', 'apt'))).toBe(false)
})

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

async function liveTap() {
  const dir = scratch()
  const remote = join(dir, 'tap.git')
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', remote)
  const { rollout } = await loadPolicies()
  const homebrew = rollout.channels.find((row) => row.id === 'homebrew')!
  homebrew.state = 'live'
  homebrew.waitingOn = []
  homebrew.repository = remote
  const stageDir = join(dir, 'stage')
  const cask = join(stageDir, 'homebrew/Casks/adea.rb')
  mkdirSync(dirname(cask), { recursive: true })
  writeFileSync(cask, 'cask "adea" do\n  version "1.2.3"\nend\n')
  const summary = {
    tag: 'v1.2.3',
    channels: [{ id: 'homebrew', status: 'staged', files: ['Casks/adea.rb'] }],
  }
  writeFileSync(join(stageDir, 'channels.json'), JSON.stringify(summary))
  return { dir, remote, rollout, stageDir, summary }
}

test('the tap publisher needs the explicit opt-in, its token and a staged cask', async () => {
  const { rollout, stageDir, summary } = await liveTap()
  expect(await publishTap(stageDir, { HOMEBREW_TAP_TOKEN: 'x' }, rollout)).toEqual({
    status: 'skipped',
    reason: 'ADEA_CHANNELS_PUBLISH is not 1',
  })
  expect(await publishTap(stageDir, { ADEA_CHANNELS_PUBLISH: '1' }, rollout)).toEqual({
    status: 'skipped',
    reason: 'HOMEBREW_TAP_TOKEN or HOMEBREW_TAP_DEPLOY_KEY_B64 is not set',
  })
  writeFileSync(
    join(stageDir, 'channels.json'),
    JSON.stringify({ ...summary, channels: [{ id: 'homebrew', status: 'skipped' }] })
  )
  expect(
    await publishTap(stageDir, { ADEA_CHANNELS_PUBLISH: '1', HOMEBREW_TAP_TOKEN: 'x' }, rollout)
  ).toEqual({ status: 'skipped', reason: 'no staged cask' })
})

test('the tap publisher commits the staged cask once and leaves an unchanged tap alone', async () => {
  const { dir, remote, rollout, stageDir } = await liveTap()
  const env = { ADEA_CHANNELS_PUBLISH: '1', HOMEBREW_TAP_TOKEN: 'x' }
  expect(await publishTap(stageDir, env, rollout)).toEqual({ status: 'published', tag: 'v1.2.3' })
  expect(git(remote, 'log', '--format=%s %an', 'main')).toBe('adea 1.2.3 A. Mahoney-Fernandes')
  expect(git(remote, 'show', 'main:Casks/adea.rb')).toContain('version "1.2.3"')
  expect(await publishTap(stageDir, env, rollout)).toEqual({ status: 'unchanged' })
  rollout.channels.find((row) => row.id === 'homebrew')!.repository = join(dir, 'missing.git')
  await expect(publishTap(stageDir, env, rollout)).rejects.toThrow('could not clone the tap')
})

test('the dry-run publisher lists every channel with its files and leaves closed gates closed', async () => {
  const { rollout, stageDir } = await liveTap()
  // The planner rendered the RPM spec, but nothing built or signed it, so it is plan only.
  const spec = join(stageDir, 'plan/rpm/adea.spec')
  mkdirSync(dirname(spec), { recursive: true })
  writeFileSync(spec, 'Name: adea\n')
  writeFileSync(
    join(stageDir, 'plan/package-channels.json'),
    JSON.stringify({ channels: { rpm: { status: 'planned', files: ['adea.spec'] } } })
  )
  const closed = await publishPlan(stageDir, {}, rollout)
  expect(closed.schema).toBe('adea-channel-publish-plan/v1')
  expect(closed.dryRun).toBe(true)
  expect(closed.channels.map((row) => row.id)).toEqual([...CHANNEL_IDS])
  expect(closed.channels.every((row) => row.action === 'blocked')).toBe(true)
  const homebrew = closed.channels.find((row) => row.id === 'homebrew')!
  expect(homebrew.source).toBe('stage')
  expect(homebrew.files).toEqual([
    {
      path: 'Casks/adea.rb',
      size: readFileSync(join(stageDir, 'homebrew/Casks/adea.rb')).length,
      sha256: sha256(readFileSync(join(stageDir, 'homebrew/Casks/adea.rb'))),
    },
  ])
  expect(homebrew.blockedBy).toEqual([
    'ADEA_CHANNELS_PUBLISH is not 1',
    'HOMEBREW_TAP_TOKEN or HOMEBREW_TAP_DEPLOY_KEY_B64 is not set',
  ])
  const rpm = closed.channels.find((row) => row.id === 'rpm')!
  expect(rpm.source).toBe('plan')
  expect(rpm.files.map((file) => file.path)).toEqual(['adea.spec'])
  expect(rpm.blockedBy).toContain('not staged (absent)')
  expect(rpm.blockedBy).toContain('published by the linux-package-feeds job, not this script')
  const winget = closed.channels.find((row) => row.id === 'winget')!
  expect(winget.publisher).toContain('wingetFork')
  expect(winget.blockedBy).toContain('the catalog takes only a published Stable')
  expect(winget.blockedBy).toContain('WINGET_GITHUB_TOKEN is not set')
  expect(winget.blockedBy).not.toContain('no wingetFork')
  const scoop = closed.channels.find((row) => row.id === 'scoop')!
  expect(scoop.repository).toBe('https://gitlab.com/adea-ai/misc/scoop-bucket.git')
  expect(scoop.blockedBy).toContain('SCOOP_BUCKET_TOKEN or SCOOP_BUCKET_DEPLOY_KEY_B64 is not set')
  expect(scoop.blockedBy).toContain('not staged (absent)')
  expect(scoop.blockedBy.some((reason) => reason.startsWith('channel is '))).toBe(false)
  expect(JSON.parse(readFileSync(join(stageDir, 'publish-plan.json'), 'utf8'))).toEqual(closed)
  const open = await publishPlan(
    stageDir,
    { ADEA_CHANNELS_PUBLISH: '1', HOMEBREW_TAP_TOKEN: 'x' },
    rollout
  )
  const opened = Object.fromEntries(open.channels.map((row) => [row.id, row.action]))
  expect(opened).toMatchObject({ homebrew: 'would-publish', winget: 'blocked', rpm: 'blocked' })
})

test('the publish command is a dry run unless asked to execute', async () => {
  const { dir, remote, rollout, stageDir } = await liveTap()
  const logs: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => void logs.push(args.join(' '))
  try {
    // The shipped policy keeps Homebrew closed, so even --execute pushes nothing.
    expect(await main(['publish', stageDir, '--execute'])).toBe(0)
    expect(logs.some((line) => line.startsWith('homebrew: blocked (stage, 1 files)'))).toBe(true)
    expect(git(dir, 'ls-remote', remote)).toBe('')
    expect(await main(['publish', stageDir])).toBe(0)
    expect(logs.at(-1)).toBe('dry run: nothing published (pass --execute to publish open channels)')
    expect(existsSync(join(stageDir, 'publish-plan.json'))).toBe(true)
  } finally {
    console.log = log
  }
  expect(rollout.channels.find((row) => row.id === 'homebrew')?.state).toBe('live')
})

test('the command line checks, lists, stages and refuses unknown commands', async () => {
  const errors: string[] = []
  const logs: string[] = []
  const error = console.error
  const log = console.log
  console.error = (...args: unknown[]) => void errors.push(args.join(' '))
  console.log = (...args: unknown[]) => void logs.push(args.join(' '))
  try {
    expect(await main(['check'])).toBe(0)
    expect(await main(['commands'])).toBe(0)
    expect(JSON.parse(logs.pop()!).map((row: { id: string }) => row.id)).toEqual([
      'winget',
      'apt',
      'pacman',
      'rpm',
      'flatpak',
      'scoop',
    ])
    const { dir, feed, tag, receipts } = feedFixture(true)
    const args = ['stage', tag, join(dir, 'out'), '--feed', feed]
    expect(await main(args)).toBe(0)
    expect(logs).toContain('homebrew: skipped (no native qualification receipt)')
    expect(
      await main([
        ...args.slice(0, 2),
        join(dir, 'tampered'),
        '--feed',
        feed,
        '--receipts',
        receipts,
      ])
    ).toBe(1)
    expect(await main(['stage', 'latest', join(dir, 'bad'), '--feed', feed])).toBe(1)
    expect(errors.pop()).toBe('Expected a release tag v<major>.<minor>.<patch>')
    expect(await main(['publish-tap', scratch()])).toBe(0)
    expect(JSON.parse(logs.pop()!)).toEqual({ status: 'skipped', reason: 'Homebrew is not live' })
    expect(await main(['stage'])).toBe(2)
    expect(errors.pop()).toStartWith('Usage: package-channels.ts')
  } finally {
    console.error = error
    console.log = log
  }
})

test('the offline rehearsal reports a missing planner instead of passing', async () => {
  const dir = join(scratch(), 'app-framework-release-tools')
  expect(await rehearse(undefined, dir)).toEqual([`release-tools not installed at ${dir}`])
})

test.skipIf(!hasPlanner())(
  'the installed planner renders every channel from synthetic Daily and Stable manifests',
  async () => {
    const out = join(scratch(), 'rehearsal')
    const error = console.error
    console.error = () => {}
    try {
      expect(await rehearse(out)).toEqual([])
    } finally {
      console.error = error
    }
    const stable = JSON.parse(readFileSync(join(out, 'stable', 'package-channels.json'), 'utf8'))
    expect(Object.keys(stable.channels).toSorted()).toEqual(
      ['apt', 'flatpak', 'homebrew', 'pacman', 'rpm', 'scoop', 'winget'].toSorted()
    )
    const { rollout } = await loadPolicies()
    for (const row of liveCommands(rollout)) {
      // Our commands check the key's fingerprint before trusting it; the planner's short ones don't.
      if (['apt', 'pacman', 'rpm'].includes(row.id)) {
        expect(stable.channels[row.id].install).toContain(row.install.split(' ').at(-1)!)
        continue
      }
      // Ours installs from the .flatpakref, which brings the address, the key and the runtime's home.
      if (row.id === 'flatpak') {
        const { repository } = rollout.channels.find((channel) => channel.id === row.id)!
        expect(row.install).toContain(repository)
        expect(stable.channels[row.id].install).toContain(repository)
        continue
      }
      expect(stable.channels[row.id].install).toBe([...row.setup, row.install].join('; '))
    }
    const bucket = JSON.parse(readFileSync(join(out, 'stable/scoop/bucket/adea.json'), 'utf8'))
    const scoop = rollout.channels.find((row) => row.id === 'scoop')!
    expect(bucket.notes).toContain(scoop.upgrade)
    expect(bucket.post_install.join('\n')).toContain("'.package-manager') -Value 'scoop'")
    expect(stable.channels.scoop.install).toBe(
      'scoop bucket add adea https://gitlab.com/adea-ai/misc/scoop-bucket.git; scoop install adea/adea'
    )
    expect(existsSync(join(out, 'daily', 'scoop', 'bucket', 'adea-daily.json'))).toBe(true)
    expect(stable.channels.homebrew.install).toBe('brew install --cask adea-ai/tap/adea')
    expect(stable.channels.winget.install).toBe('winget install --exact --id Adea.Adea')
    expect(stable.channels.apt.install).toContain('/apt/adea/adea-desktop.sources')
    expect(stable.channels.apt.install.endsWith(' && sudo apt install adea-desktop')).toBe(true)
    expect(existsSync(join(out, 'daily', 'homebrew', 'Casks', 'adea@daily.rb'))).toBe(true)
    expect(
      readFileSync(
        join(out, 'stable', 'winget', 'manifests/a/Adea/Adea/9.0.0/Adea.Adea.installer.yaml'),
        'utf8'
      )
    ).toContain(
      'InstallerType: exe\nScope: user\nInstallerSwitches:\n  Silent: "--package-manager=winget"'
    )
  },
  120_000
)

const hasTool = (name: string) => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0

test.skipIf(!hasPlanner() || !hasTool('gpg') || !hasTool('dpkg-deb'))(
  'stage signs an APT repository from the exact release .deb with the pinned key',
  async () => {
    const { dir, feed, tag } = feedFixture()
    // A real .deb and a throwaway key; the GnuPG home is short so its agent socket fits.
    const root = join(dir, 'deb')
    mkdirSync(join(root, 'DEBIAN'), { recursive: true })
    // dpkg-deb requires a traversable control directory even under a private umask.
    chmodSync(join(root, 'DEBIAN'), 0o755)
    writeFileSync(
      join(root, 'DEBIAN/control'),
      'Package: adea-desktop\nVersion: 1.2.3\nArchitecture: amd64\nMaintainer: Adea <team@adea.dev>\nDescription: fixture\n'
    )
    const name = `Adea-${tag}-linux-x64.deb`
    const deb = join(feed, tag, name)
    expect(spawnSync('dpkg-deb', ['--build', '--root-owner-group', root, deb]).status).toBe(0)
    const release = JSON.parse(readFileSync(join(feed, tag, 'release.json'), 'utf8'))
    const bytes = readFileSync(deb)
    release.assets = release.assets.map((row: { name: string }) =>
      row.name === name ? { name, size: bytes.length, sha256: sha256(bytes) } : row
    )
    writeFileSync(join(feed, tag, 'release.json'), JSON.stringify(release))
    const home = mkdtempSync('/tmp/adea-gpg-')
    scratches.push(home)
    const gpg = (...args: string[]) =>
      spawnSync('gpg', ['--batch', '--homedir', home, ...args], { encoding: 'utf8' })
    expect(
      gpg('--passphrase', '', '--quick-gen-key', 'fixture <f@example.invalid>', 'ed25519', 'sign')
        .status
    ).toBe(0)
    const fingerprint = gpg('--with-colons', '--list-keys')
      .stdout.split('\n')
      .find((line) => line.startsWith('fpr:'))!
      .split(':')[9]!
    const key = spawnSync('gpg', ['--batch', '--homedir', home, '--export-secret-keys'])
    gpg('--batch', '--yes', '--delete-secret-and-public-key', fingerprint)
    const summary = await stage(
      { tag, out: join(dir, 'out'), phase: 'preflight', feed },
      {
        ADEA_PACKAGING_GPG_KEY_B64: key.stdout.toString('base64'),
        ADEA_PACKAGING_KEY_FINGERPRINT: fingerprint,
      }
    )
    const apt = summary.channels.find((row) => row.id === 'apt')
    expect(apt).toMatchObject({ status: 'staged' })
    expect(apt?.files).toEqual(
      expect.arrayContaining(['dists/stable/InRelease', `pool/main/a/adea-desktop/${name}`])
    )
    expect(readFileSync(join(dir, 'out/apt/pool/main/a/adea-desktop', name))).toEqual(bytes)
    expect(
      readFileSync(join(dir, 'out/apt/dists/stable/main/binary-amd64/Packages'), 'utf8')
    ).toContain('Package: adea-desktop\n')
  },
  120_000
)

test('preflight stages the Adea Flatpak recipe pinned to the exact Linux payload', async () => {
  const { dir, feed, tag } = feedFixture()
  const bytes = Buffer.from('portable linux payload')
  const name = `Adea-${tag}-linux-x64.tar.zst`
  writeFileSync(join(feed, tag, name), bytes)
  const releasePath = join(feed, tag, 'release.json')
  const release = JSON.parse(readFileSync(releasePath, 'utf8'))
  release.assets.push({ name, size: bytes.length, sha256: sha256(bytes) })
  writeFileSync(releasePath, JSON.stringify(release))
  const out = join(dir, 'preflight')
  const summary = await stage({ tag, out, phase: 'preflight', feed }, {})
  expect(summary.channels.find((row) => row.id === 'flatpak')?.status).toBe('staged')
  const manifest = JSON.parse(readFileSync(join(out, 'flatpak', 'dev.adea.desktop.json'), 'utf8'))
  expect(manifest['app-id']).toBe('dev.adea.desktop')
  expect(manifest.command).toBe('adea')
  // Its terminals, Git and agents are the person's own, so it works on the computer itself.
  expect(manifest['finish-args']).toContain('--filesystem=host')
  expect(manifest['finish-args']).toContain('--talk-name=org.freedesktop.Flatpak')
  expect(manifest['finish-args']).toContain('--env=ADEA_LINUX_PACKAGE_FORMAT=flatpak')
  const app = manifest.modules.at(-1)
  expect(app.name).toBe('adea')
  expect(app.sources[0]).toEqual({
    type: 'archive',
    url: `https://adea.dev/releases/adea/${tag}/${name}`,
    sha256: sha256(bytes),
    'strip-components': 0,
  })
  expect(app['build-commands']).toContain(
    'install -Dm644 dev.adea.desktop.metainfo.xml /app/share/metainfo/dev.adea.desktop.metainfo.xml'
  )
  for (const file of ['adea-flatpak', 'adea-host-spawn.c', 'dev.adea.desktop.desktop'])
    expect(existsSync(join(out, 'flatpak', file))).toBe(true)
  expect(readFileSync(join(out, 'flatpak', 'dev.adea.desktop.metainfo.xml'), 'utf8')).toContain(
    '<release version="1.2.3" type="development"/>'
  )
})

test('the Scoop channel installs the portable Windows bundle and agrees with the planner policy', async () => {
  const { rollout, policy } = await loadPolicies()
  const scoop = rollout.channels.find((row) => row.id === 'scoop')!
  const shared = (policy.channels as Record<string, Record<string, string>>).scoop!
  expect(scoop).toMatchObject({
    platform: 'windows-x64',
    track: 'stable',
    state: 'live',
    generator: 'scoop-bucket',
    asset: 'Adea-{tag}-windows-x64.tar.zst',
    repository: shared.repository,
  })
  // The portable archive unpacks to Adea/bin/launcher.exe (apps/desktop/scripts/smoke-github-preview.ts).
  expect(shared).toMatchObject({
    bundleRoot: 'Adea',
    launcher: 'bin/launcher.exe',
    executable: 'adea',
  })
  expect(rollout.wingetFork).toBe('andrewm-f/winget-pkgs')
})

test('the check rejects Scoop and WinGet fork drift', async () => {
  const base = await loadPolicies()
  const scoopAt = base.rollout.channels.findIndex((row) => row.id === 'scoop')
  const wingetAt = base.rollout.channels.findIndex((row) => row.id === 'winget')
  const shared = (p: typeof base) =>
    (p.policy.channels as Record<string, Record<string, string>>).scoop!
  const cases: Array<[(p: typeof base) => void, string]> = [
    [
      (p) => void (shared(p).repository = 'https://gitlab.com/adea-ai/misc/other-bucket.git'),
      'scoop: repository differs from package-channels.json',
    ],
    [
      (p) => void (p.rollout.channels[scoopAt]!.install = 'scoop install other/adea'),
      'scoop: install must name adea/adea',
    ],
    [
      (p) => void (p.rollout.channels[scoopAt]!.setup = []),
      'scoop: setup must add the adea bucket from the repository',
    ],
    [
      (p) => void (shared(p).artifact = 'Adea-{tag}-windows-x64-Setup.zip'),
      'scoop: asset differs from package-channels.json',
    ],
    [
      (p) => {
        p.rollout.channels[scoopAt]!.state = 'live'
        p.rollout.channels[scoopAt]!.waitingOn = []
        delete p.rollout.tapCommitter
      },
      'scoop: a live bucket needs tapCommitter',
    ],
    [
      (p) => void (p.rollout.wingetFork = 'microsoft/winget'),
      'channel-rollout.json: wingetFork must be <owner>/winget-pkgs',
    ],
    [
      (p) => {
        p.rollout.channels[wingetAt]!.state = 'live'
        p.rollout.channels[wingetAt]!.waitingOn = []
        delete p.rollout.wingetFork
      },
      'winget: a live WinGet channel needs wingetFork',
    ],
  ]
  for (const [mutate, problem] of cases) {
    const policies = clone(base)
    mutate(policies)
    expect(checkPolicies(policies)).toContain(problem)
  }
})

function windowsFeed() {
  const dir = scratch()
  const feed = join(dir, 'feed')
  const tag = 'v1.2.3'
  mkdirSync(join(feed, tag), { recursive: true })
  // The planner needs every direct download of the release page next to the Scoop payload.
  const names = [
    'macos-arm64.dmg',
    'windows-x64-Setup.exe',
    'linux-x64.deb',
    'linux-x64.AppImage',
    'macos-x64.dmg',
    'linux-arm64.deb',
    'linux-arm64.AppImage',
    'windows-x64.tar.zst',
  ].map((suffix) => `Adea-${tag}-${suffix}`)
  const assets = names.map((name) => {
    const bytes = Buffer.from(`${name} bytes`)
    writeFileSync(join(feed, tag, name), bytes)
    return { name, size: bytes.length, sha256: sha256(bytes) }
  })
  const asset = assets.at(-1)!
  writeFileSync(
    join(feed, tag, 'release.json'),
    JSON.stringify({ tag, channel: 'stable', publishedAt: '2026-11-27T00:00:00Z', assets })
  )
  const receipts = join(dir, 'receipts')
  mkdirSync(receipts)
  return { dir, feed, tag, asset, receipts }
}

test('stage renders the Scoop manifest only from a passing receipt for the exact payload', async () => {
  const { dir, feed, tag, asset, receipts } = windowsFeed()
  const noReceipt = await stage({ tag, out: join(dir, 'a'), phase: 'preflight', feed }, {})
  expect(noReceipt.channels.find((row) => row.id === 'scoop')).toMatchObject({
    status: 'skipped',
    reason: 'no native qualification receipt',
  })

  writeFileSync(join(receipts, 'scoop.json'), JSON.stringify({ tag, passed: true, asset }))
  const out = join(dir, 'b')
  const summary = await stage({ tag, out, phase: 'preflight', feed, receipts }, {})
  expect(summary.channels.find((row) => row.id === 'scoop')?.status).toBe('staged')
  const manifest = JSON.parse(readFileSync(join(out, 'scoop/bucket/adea.json'), 'utf8'))
  expect(manifest).toMatchObject({
    version: '1.2.3',
    architecture: {
      '64bit': { url: `https://adea.dev/releases/adea/${tag}/${asset.name}`, hash: asset.sha256 },
    },
    extract_dir: 'Adea',
    bin: [['bin\\launcher.exe', 'adea']],
  })
  expect(manifest.post_install.join('\n')).toContain("'.package-manager'")

  writeFileSync(
    join(receipts, 'scoop.json'),
    JSON.stringify({ tag, passed: true, asset: { ...asset, sha256: '0'.repeat(64) } })
  )
  const refused = await stage({ tag, out: join(dir, 'c'), phase: 'preflight', feed, receipts }, {})
  expect(refused.channels.find((row) => row.id === 'scoop')).toMatchObject({
    status: 'failed',
    reason: 'the Scoop receipt is not a passing receipt for this exact payload',
  })
})

test('the Scoop publisher needs a live channel, the opt-in and its token, then commits once', async () => {
  const dir = scratch()
  const remote = join(dir, 'bucket.git')
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', remote)
  const { rollout } = await loadPolicies()
  const stageDir = join(dir, 'stage')
  const file = join(stageDir, 'scoop/bucket/adea.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{"version":"1.2.3"}\n')
  writeFileSync(
    join(stageDir, 'channels.json'),
    JSON.stringify({
      tag: 'v1.2.3',
      channels: [{ id: 'scoop', status: 'staged', files: ['bucket/adea.json'] }],
    })
  )
  const env = { ADEA_CHANNELS_PUBLISH: '1', SCOOP_BUCKET_TOKEN: 'x' }
  const scoop = rollout.channels.find((row) => row.id === 'scoop')!
  scoop.repository = remote
  scoop.state = 'staged'
  expect(await publishScoop(stageDir, env, rollout)).toEqual({
    status: 'skipped',
    reason: 'Scoop is not live',
  })
  scoop.state = 'live'
  scoop.waitingOn = []
  expect(await publishScoop(stageDir, { SCOOP_BUCKET_TOKEN: 'x' }, rollout)).toEqual({
    status: 'skipped',
    reason: 'ADEA_CHANNELS_PUBLISH is not 1',
  })
  expect(await publishScoop(stageDir, { ADEA_CHANNELS_PUBLISH: '1' }, rollout)).toEqual({
    status: 'skipped',
    reason: 'SCOOP_BUCKET_TOKEN or SCOOP_BUCKET_DEPLOY_KEY_B64 is not set',
  })
  expect(await publishScoop(stageDir, env, rollout)).toEqual({ status: 'published', tag: 'v1.2.3' })
  expect(git(remote, 'show', 'main:bucket/adea.json')).toBe('{"version":"1.2.3"}')
  expect(await publishScoop(stageDir, env, rollout)).toEqual({ status: 'unchanged' })
})

test.skipIf(!hasPlanner())(
  'the WinGet publisher only plans the fork pull request while its gates are closed',
  async () => {
    // Real manifests from the installed planner's offline rehearsal (Stable 9.0.0).
    const rehearsal = join(scratch(), 'rehearsal')
    const error = console.error
    console.error = () => {}
    try {
      expect(await rehearse(rehearsal)).toEqual([])
    } finally {
      console.error = error
    }
    const stageDir = join(scratch(), 'stage')
    const base = 'manifests/a/Adea/Adea/9.0.0'
    const files = ['installer', 'locale.en-US', ''].map(
      (kind) => `${base}/Adea.Adea${kind ? `.${kind}` : ''}.yaml`
    )
    for (const path of files) {
      mkdirSync(dirname(join(stageDir, 'winget', path)), { recursive: true })
      writeFileSync(
        join(stageDir, 'winget', path),
        readFileSync(join(rehearsal, 'stable', 'winget', path))
      )
    }
    writeFileSync(
      join(stageDir, 'channels.json'),
      JSON.stringify({
        tag: 'v9.0.0',
        phase: 'preflight',
        channels: [{ id: 'winget', status: 'staged', files }],
      })
    )
    const result = (await publishWinget(stageDir, true, {})) as {
      status: string
      blockedBy: string[]
      plan: { fork: string }
    }
    expect(result.status).toBe('planned')
    expect(result.plan.fork).toBe('andrewm-f/winget-pkgs')
    expect(result.blockedBy).toEqual([
      'the catalog takes only a published Stable',
      'ADEA_CHANNELS_PUBLISH is not 1',
      'WINGET_GITHUB_TOKEN is not set',
    ])
  },
  120_000
)

test('stage preserves the full HTTPS feed path with or without a trailing slash', async () => {
  const seen: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    seen.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  try {
    await expect(
      stage(
        {
          tag: 'v0.175.0',
          out: join(scratch(), 'stage-no-slash'),
          phase: 'preflight',
          feed: 'https://feed.invalid/releases/adea',
        },
        {}
      )
    ).rejects.toThrow()
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(seen).toContain('https://feed.invalid/releases/adea/v0.175.0/release.json')
})
