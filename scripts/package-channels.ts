#!/usr/bin/env bun
// Package-manager channels for the Adea desktop app (adea#291). Every channel is generated from the
// exact release manifest the feed serves (`<tag>/release.json`, and `channels/stable.json` for a
// Stable catalog), never from rebuilt bytes, with the shared release-tools commands
// (app-framework#12). This script stages files only; the one publisher it has (the Homebrew tap)
// runs only for a channel marked live, with ADEA_CHANNELS_PUBLISH=1 and its token present.
//
//   bun scripts/package-channels.ts check
//   bun scripts/package-channels.ts commands
//   bun scripts/package-channels.ts stage <tag> <new-output-dir> [--phase preflight|published-stable]
//       [--feed <https base or local directory>] [--receipts <directory>]
//   bun scripts/package-channels.ts publish <stage-output-dir> [--execute]
//       Dry run by default: writes <stage-output-dir>/publish-plan.json with what every channel
//       would push, where, and which gates are still closed. --execute publishes only the open
//       Homebrew channel (through publish-tap); the others keep their own publishers.
//   bun scripts/package-channels.ts publish-tap <stage-output-dir>
//   bun scripts/package-channels.ts rehearse [<new-output-dir>]
//       Offline: plans every channel in package-channels.json from synthetic Daily and Stable
//       manifests with the installed release-tools planner, and checks what it renders. It reads no
//       feed, needs no key or token, and publishes nothing.
//
// Environment (all optional; a channel without its input is reported as skipped):
//   ADEA_PACKAGING_GPG_KEY_B64       packaging private key (the Pacman key), signs the APT stage
//   ADEA_PACKAGING_KEY_FINGERPRINT   its pinned 40-hex primary fingerprint
//   ADEA_CHANNELS_PUBLISH=1          allows publish-tap to push
//   HOMEBREW_TAP_TOKEN               write token for the tap repository (publish-tap only)
// Secrets reach only the child process that needs them, through its environment.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { stageFlatpakManifest } from './stage-flatpak-manifest'

export const root = resolve(import.meta.dir, '..')
const policyDir = join(root, 'apps/desktop/release-policy')
const releaseCli = join(root, 'apps/desktop/node_modules/.bin/adea-release')
const gitlabTags = 'https://gitlab.com/api/v4/projects/adea-ai%2Fade%2Fadea/repository/tags/'

export const CHANNEL_IDS = ['homebrew', 'winget', 'apt', 'pacman', 'aur', 'rpm', 'flatpak'] as const
type ChannelId = (typeof CHANNEL_IDS)[number]
type State = 'live' | 'staged' | 'deferred'
export type RolloutChannel = {
  id: ChannelId
  name: string
  platform: 'macos-arm64' | 'windows-x64' | 'linux-x64'
  track: 'stable' | 'daily'
  state: State
  asset: string
  generator: string
  repository: string
  keyFingerprint: string | null
  setup: string[]
  install: string
  upgrade: string
  uninstall: string
  updates: 'manager'
  waitingOn: string[]
}
export type Rollout = { schema: string; feed: string; policy: string; channels: RolloutChannel[] }
type Asset = { name: string; size: number; sha256: string }
type Manifest = { tag: string; channel?: string; publishedAt?: string; assets: Asset[] }

const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T
export const loadPolicies = async () => ({
  rollout: await json<Rollout>(join(policyDir, 'channel-rollout.json')),
  policy: await json<Record<string, unknown>>(join(policyDir, 'package-channels.json')),
  catalog: await json<Record<string, Record<string, string>>>(
    join(policyDir, 'stable-catalog.json')
  ),
  apt: await json<Record<string, string>>(join(policyDir, 'apt-repository.json')),
  release: await json<Record<string, unknown>>(join(root, 'apps/desktop/release-config.json')),
})
type Policies = Awaited<ReturnType<typeof loadPolicies>>

const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const FINGERPRINT = /^[A-F0-9]{40}$/

/** Problems with the channel policies; empty when they agree with each other. */
export function checkPolicies({ rollout, policy, catalog, apt, release }: Policies): string[] {
  const problems: string[] = []
  const fail = (message: string) => problems.push(message)
  if (rollout.schema !== 'adea-channel-rollout/v1') fail('channel-rollout.json: unknown schema')
  if (policy.schema !== 'framework/package-channels/v1')
    fail('package-channels.json: unknown schema')
  if (policy.appId !== release.appId)
    fail('package-channels.json: appId differs from release-config')
  const feed = (release.releaseFeed as { base: string; app: string }) ?? {}
  if (rollout.feed !== `${feed.base}${feed.app}/` || policy.releaseBase !== rollout.feed)
    fail('feed base differs between rollout, policy and release-config')
  const ids = rollout.channels.map((channel) => channel.id)
  if (new Set(ids).size !== ids.length || ids.some((id) => !CHANNEL_IDS.includes(id)))
    fail('channel-rollout.json: unknown or duplicate channel')
  const shared = (policy.channels ?? {}) as Record<string, Record<string, unknown>>
  const arch = (release.archPackage ?? {}) as Record<string, unknown>
  for (const channel of rollout.channels) {
    const at = `${channel.id}:`
    if (!['live', 'staged', 'deferred'].includes(channel.state)) fail(`${at} invalid state`)
    if (channel.updates !== 'manager') fail(`${at} the package manager must own upgrades`)
    if (!/^Adea-\{tag\}-[A-Za-z0-9-]+(\.[A-Za-z0-9]+)+$/.test(channel.asset))
      fail(`${at} asset must be an Adea-{tag}- template`)
    if (!channel.repository.startsWith('https://')) fail(`${at} repository must be HTTPS`)
    if (channel.keyFingerprint !== null && !FINGERPRINT.test(channel.keyFingerprint))
      fail(`${at} keyFingerprint must be 40 upper-case hex`)
    const text = [...channel.setup, channel.install, channel.upgrade, channel.uninstall].join('\n')
    if (text.includes('{fingerprint}') && channel.state === 'live' && !channel.keyFingerprint)
      fail(`${at} a live channel must pin the key fingerprint its commands verify`)
    if (/\{(?!fingerprint\})/.test(text)) fail(`${at} commands may use only {fingerprint}`)
    if (/http:\/\//.test(text)) fail(`${at} commands must use HTTPS`)
    if (channel.state === 'live' && channel.waitingOn.length)
      fail(`${at} a live channel cannot still be waiting on inputs`)
    if (channel.state !== 'live' && !channel.waitingOn.length)
      fail(`${at} a channel that is not live must say what it is waiting on`)
    if ((channel.id === 'homebrew' || channel.id === 'winget') && channel.track !== 'stable')
      fail(`${at} public catalogs follow Stable`)
    if (channel.id === 'homebrew' || channel.id === 'winget') {
      if (catalog[channel.id]?.artifact !== channel.asset)
        fail(`${at} asset differs from stable-catalog.json`)
    }
    if (channel.id === 'homebrew') {
      // The planner takes the tap as Homebrew names it (<owner>/homebrew-<name>), not as a GitLab
      // project path; the clone URL lives in `repository`. Users then tap it as <owner>/<name>.
      const tap = String(shared.homebrew?.tap ?? '')
      const match = /^([A-Za-z0-9][A-Za-z0-9-]*)\/homebrew-([a-z0-9][a-z0-9-]*)$/.exec(tap)
      if (!match) fail(`${at} package-channels tap must be <owner>/homebrew-<name>, not ${tap}`)
      else {
        const name = `${match[1]}/${match[2]}`
        const token = String(shared.homebrew?.token ?? '')
        if (!channel.setup.includes(`brew tap ${name} ${channel.repository}`))
          fail(`${at} setup must tap ${name} from the repository`)
        if (!channel.install.endsWith(` ${name}/${token}`))
          fail(`${at} install must name the cask ${name}/${token}`)
      }
    }
    const framework = channel.id === 'aur' ? undefined : shared[channel.id]
    if (channel.id !== 'aur' && !framework) fail(`${at} missing from package-channels.json`)
    if (framework?.artifact !== undefined && framework.artifact !== channel.asset)
      fail(`${at} asset differs from package-channels.json`)
    if (channel.id === 'apt') {
      if (apt.assetName !== channel.asset) fail(`${at} asset differs from apt-repository.json`)
      if (framework && framework.packageName !== apt.packageName)
        fail(`${at} package name differs between package-channels and apt-repository`)
      if (framework && framework.suite !== channel.track)
        fail(`${at} suite differs from the rollout track`)
    }
    if (channel.id === 'pacman' || channel.id === 'aur') {
      const repo = (arch.repository ?? {}) as Record<string, string>
      if (arch.channel !== channel.track) fail(`${at} track differs from archPackage.channel`)
      if (!channel.install.includes(String(arch.pkgname))) fail(`${at} installs another package`)
      if (channel.id === 'pacman' && repo.base !== channel.repository)
        fail(`${at} repository differs from archPackage.repository.base`)
      if (
        channel.id === 'pacman' &&
        channel.keyFingerprint &&
        repo.keyFingerprint !== channel.keyFingerprint
      )
        fail(`${at} keyFingerprint differs from archPackage.repository.keyFingerprint`)
    }
  }
  return problems
}

const fill = (line: string, fingerprint: string | null) =>
  fingerprint ? line.replaceAll('{fingerprint}', fingerprint) : line

/** The copyable commands for every live channel, as the download page shows them. */
export function liveCommands(rollout: Rollout) {
  return rollout.channels
    .filter((channel) => channel.state === 'live')
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      platform: channel.platform,
      track: channel.track,
      setup: channel.setup.map((line) => fill(line, channel.keyFingerprint)),
      install: fill(channel.install, channel.keyFingerprint),
      upgrade: fill(channel.upgrade, channel.keyFingerprint),
      uninstall: fill(channel.uninstall, channel.keyFingerprint),
    }))
}

async function readFeed(feed: string, key: string): Promise<Manifest> {
  if (!feed.startsWith('https://')) return json<Manifest>(join(feed, key))
  const response = await fetch(new URL(key, feed))
  if (!response.ok) throw new Error(`feed ${key}: HTTP ${response.status}`)
  return (await response.json()) as Manifest
}

const sha256File = async (path: string) => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** Fetches one manifest asset into dir and verifies its exact size and SHA-256. */
async function fetchAsset(feed: string, tag: string, asset: Asset, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const target = join(dir, asset.name)
  if (feed.startsWith('https://')) {
    const response = await fetch(new URL(`${tag}/${asset.name}`, feed))
    if (!response.ok) throw new Error(`asset ${asset.name}: HTTP ${response.status}`)
    await Bun.write(target, response)
  } else await cp(join(feed, tag, asset.name), target)
  const stat = await lstat(target)
  if (stat.size !== asset.size || (await sha256File(target)) !== asset.sha256)
    throw new Error(`asset ${asset.name} differs from the release manifest`)
  return target
}

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(releaseCli, args, {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir(), ...env },
    timeout: 600_000,
  })
  if (result.error || result.status !== 0)
    throw new Error((result.stderr || result.stdout || String(result.error)).trim().slice(0, 500))
  return result.stdout.trim()
}

/** Whether the installed release-tools has the shared package-channels planner (app-framework#12). */
export function hasPlanner(): boolean {
  if (!existsSync(releaseCli)) return false
  const usage = spawnSync(releaseCli, [], { encoding: 'utf8' })
  return /[<|]package-channels[|>]/.test(`${usage.stderr}${usage.stdout}`)
}

type Outcome = {
  id: ChannelId
  state: State
  track: string
  status: string
  reason?: string
  files?: string[]
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listFiles(path, base)))
    else out.push(path.slice(base.length + 1))
  }
  return out.toSorted()
}

type FetchReleaseTag = (url: URL, init: RequestInit) => Promise<Response>

async function protectedReleaseSource(tag: string, fetchTag: FetchReleaseTag): Promise<string> {
  const response = await fetchTag(new URL(encodeURIComponent(tag), gitlabTags), {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok)
    throw new Error(`Could not verify the protected release tag ${tag}: HTTP ${response.status}`)
  const ref = (await response.json()) as {
    name?: string
    protected?: boolean
    commit?: { id?: string }
  } | null
  const source = ref?.commit?.id
  if (
    ref?.name !== tag ||
    ref.protected !== true ||
    typeof source !== 'string' ||
    !/^[0-9a-f]{40}$/.test(source)
  )
    throw new Error(`Could not verify the protected release tag ${tag}`)
  return source
}

export async function stage(
  options: Readonly<{ tag: string; out: string; phase: string; feed: string; receipts?: string }>,
  env: Record<string, string | undefined> = process.env,
  fetchTag: FetchReleaseTag = fetch
) {
  const { tag, out, phase, feed, receipts } = options
  if (!TAG.test(tag)) throw new Error('Expected a release tag v<major>.<minor>.<patch>')
  if (phase !== 'preflight' && phase !== 'published-stable') throw new Error('Unknown phase')
  if (!isAbsolute(out)) throw new Error('Expected an absolute output directory')
  const policies = await loadPolicies()
  const problems = checkPolicies(policies)
  if (problems.length) throw new Error(`channel policies disagree:\n${problems.join('\n')}`)
  const manifest = await readFeed(feed, `${tag}/release.json`)
  if (manifest.tag !== tag || !Array.isArray(manifest.assets))
    throw new Error('release.json does not describe the requested tag')
  const stablePointer =
    phase === 'published-stable' ? await readFeed(feed, 'channels/stable.json') : undefined
  if (stablePointer && stablePointer.tag !== tag)
    throw new Error(`Stable is ${stablePointer.tag}, not ${tag}`)
  // Promotion can select a tag older than the pipeline checkout. Only the protected release tag
  // supplies the expected source for published native receipts. Staging without receipts still
  // works when there is no catalog candidate.
  const catalogSourceSha =
    stablePointer && receipts ? await protectedReleaseSource(tag, fetchTag) : undefined
  const sourceSha = catalogSourceSha ?? env.SOURCE_SHA ?? env.CI_COMMIT_SHA ?? env.CIRCLE_SHA1

  await mkdir(out) // refuses an existing directory
  const scratch = await mkdtemp(join(tmpdir(), 'adea-channels-'))
  const inputs = join(scratch, 'inputs')
  await mkdir(inputs)
  const manifestPath = join(inputs, 'release.json')
  await writeFile(manifestPath, JSON.stringify(manifest))
  const pointerPath = stablePointer ? join(inputs, 'stable.json') : undefined
  if (pointerPath) await writeFile(pointerPath, JSON.stringify(stablePointer))
  const outcomes: Outcome[] = []
  try {
    for (const channel of policies.rollout.channels) {
      const base = { id: channel.id, state: channel.state, track: channel.track }
      const assetName = channel.asset.replace('{tag}', tag)
      const asset = manifest.assets.find((row) => row.name === assetName)
      const skip = (reason: string) => outcomes.push({ ...base, status: 'skipped', reason })
      try {
        if (channel.id === 'flatpak' && phase === 'preflight') {
          if (!asset) {
            skip(`${assetName} is not in the release`)
            continue
          }
          const target = join(out, channel.id)
          await stageFlatpakManifest(
            target,
            join(policyDir, 'flatpak'),
            policies.rollout.feed,
            tag,
            asset,
            manifest
          )
          outcomes.push({ ...base, status: 'staged', files: await listFiles(target) })
          continue
        }
        if (channel.state === 'deferred') {
          outcomes.push({ ...base, status: 'deferred', reason: channel.waitingOn.join('; ') })
          continue
        }
        if (channel.generator === 'pacman-repo' || channel.generator === 'publish-arch') {
          skip('published by the release lane (scripts/desktop-release.sh)')
          continue
        }
        if (!asset) {
          skip(`${assetName} is not in the release`)
          continue
        }
        const target = join(out, channel.id)
        if (channel.generator === 'prepare-stable-catalog') {
          const receipt = receipts && join(receipts, `${channel.id}.json`)
          if (!receipt || !existsSync(receipt)) {
            skip('no native qualification receipt')
            continue
          }
          if (!sourceSha) throw new Error('SOURCE_SHA is required with a receipt')
          const installer = await fetchAsset(feed, tag, asset, join(scratch, channel.id))
          run([
            'prepare-stable-catalog',
            channel.id,
            phase,
            sourceSha,
            join(policyDir, 'stable-catalog.json'),
            receipt,
            manifestPath,
            installer,
            target,
            ...(pointerPath ? [pointerPath] : []),
          ])
        } else if (channel.generator === 'stage-apt-repository') {
          const key = env.ADEA_PACKAGING_GPG_KEY_B64
          const fingerprint = env.ADEA_PACKAGING_KEY_FINGERPRINT
          if (!key || !fingerprint) {
            skip('no packaging signing key')
            continue
          }
          if (!FINGERPRINT.test(fingerprint))
            throw new Error('ADEA_PACKAGING_KEY_FINGERPRINT is not 40 hex')
          const deb = await fetchAsset(feed, tag, asset, join(scratch, channel.id))
          const home = join(scratch, 'gnupg')
          await mkdir(home, { mode: 0o700 })
          const imported = spawnSync('gpg', ['--batch', '--homedir', home, '--import'], {
            input: Buffer.from(key, 'base64'),
          })
          if (imported.status !== 0) throw new Error('could not import the packaging key')
          const aptPolicy = join(inputs, 'apt-policy.json')
          // stage-apt-repository takes the release's file name, not the {tag} template.
          await writeFile(
            aptPolicy,
            JSON.stringify({ ...policies.apt, assetName: asset.name, suite: channel.track })
          )
          run([
            'stage-apt-repository',
            tag,
            aptPolicy,
            manifestPath,
            deb,
            target,
            home,
            fingerprint,
          ])
        } else {
          skip(`no generator for ${channel.generator}`)
          continue
        }
        outcomes.push({ ...base, status: 'staged', files: await listFiles(target) })
      } catch (error) {
        outcomes.push({
          ...base,
          status: 'failed',
          reason: String((error as Error).message ?? error),
        })
      }
    }
    let planner: { status: string; reason?: string; channels?: Record<string, PlanRow> } = {
      status: 'unavailable',
    }
    if (hasPlanner()) {
      try {
        run([
          'package-channels',
          join(policyDir, 'package-channels.json'),
          manifestPath,
          join(out, 'plan'),
        ])
        planner = { status: 'planned' }
      } catch (error) {
        planner = { status: 'failed', reason: String((error as Error).message ?? error) }
      }
      // The planner writes its per-channel result even when one channel fails.
      const plan = await readPlan(join(out, 'plan'))
      if (plan) planner.channels = planStatuses(plan)
    }
    const summary = {
      schema: 'adea-channel-stage/v1',
      tag,
      phase,
      ...(catalogSourceSha ? { catalogSourceSha } : {}),
      planner,
      channels: outcomes,
      commands: liveCommands(policies.rollout),
    }
    await writeFile(join(out, 'channels.json'), `${JSON.stringify(summary, null, 2)}\n`)
    return summary
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

type PlanRow = { status: string; reason?: string }
type Plan = {
  appId: string
  tag: string
  channel: string
  channels: Record<
    string,
    PlanRow & { catalogEligible?: boolean; asset?: Asset & { url: string }; files?: string[] }
  >
}
const readPlan = async (dir: string) =>
  existsSync(join(dir, 'package-channels.json'))
    ? json<Plan>(join(dir, 'package-channels.json'))
    : undefined
const planStatuses = (plan: Plan) =>
  Object.fromEntries(
    Object.entries(plan.channels).map(([id, row]) => [
      id,
      row.reason ? { status: row.status, reason: row.reason } : { status: row.status },
    ])
  )

// Synthetic inputs for the offline rehearsal: a tag no release will use, a source SHA of ones and a
// fingerprint of zeros that no real key has. They make the planner render every channel; none of
// them is an enrollment, a key or a supported install command.
const REHEARSAL_TAG = 'v9.0.0'
const REHEARSAL_SOURCE = '1'.repeat(40)
const REHEARSAL_FINGERPRINT = '0'.repeat(40)
const REHEARSAL_FORMATS = [
  'macos-arm64.dmg',
  'windows-x64-Setup.zip',
  'linux-x64.deb',
  'linux-x64.AppImage',
  'linux-x64.tar.zst',
]

/**
 * Plans every channel offline from synthetic Daily and Stable manifests with the installed
 * release-tools planner, and checks the result: the real policy plans each channel (Pacman with a
 * placeholder fingerprint until the real one is pinned), only Stable is catalog eligible, every
 * rendered URL and checksum is the manifest's, a missing package payload fails only the channels
 * built from it, and a missing direct download or a manifest for another app is refused. Returns
 * the problems found; empty means it passed.
 */
export async function rehearse(out?: string, cli = releaseCli): Promise<string[]> {
  if (!existsSync(cli)) return [`release-tools planner not installed at ${cli}`]
  const problems: string[] = []
  const fail = (message: string) => problems.push(message)
  const policies = await loadPolicies()
  problems.push(...checkPolicies(policies))
  const work = out ?? (await mkdtemp(join(tmpdir(), 'adea-channel-rehearsal-')))
  if (out) await mkdir(out)
  const plan = (args: string[]) =>
    spawnSync(cli, ['package-channels', ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir() },
      timeout: 120_000,
    })
  try {
    const policy = structuredClone(policies.policy) as {
      appId: string
      releaseBase: string
      channels: Record<string, Record<string, unknown>>
    }
    const ids = Object.keys(policy.channels).toSorted()
    const fixtureFingerprint = policy.channels.pacman && !policy.channels.pacman.keyFingerprint
    if (fixtureFingerprint) policy.channels.pacman!.keyFingerprint = REHEARSAL_FINGERPRINT
    const assets = REHEARSAL_FORMATS.map((format) => {
      const name = `Adea-${REHEARSAL_TAG}-${format}`
      return {
        name,
        size: 42,
        sha256: createHash('sha256').update(`fixture:${name}`).digest('hex'),
      }
    })
    const daily = {
      schema: 'framework/daily-batch/v1',
      identity: { appId: policy.appId, tag: REHEARSAL_TAG, sourceSha: REHEARSAL_SOURCE },
      artifacts: assets,
    }
    const stable = { tag: REHEARSAL_TAG, channel: 'stable', assets }
    const write = async (name: string, value: unknown) => {
      await writeFile(join(work, name), `${JSON.stringify(value, null, 2)}\n`)
      return join(work, name)
    }
    for (const [channel, manifest] of [
      ['daily', daily],
      ['stable', stable],
    ] as const) {
      const policyPath = await write(`${channel}.policy.json`, {
        ...policy,
        channels: { ...policy.channels, apt: { ...policy.channels.apt, suite: channel } },
      })
      const result = plan([
        policyPath,
        await write(`${channel}.json`, manifest),
        join(work, channel),
      ])
      const rendered = await readPlan(join(work, channel))
      if (result.status !== 0 || !rendered) {
        fail(`${channel}: planner failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`)
        continue
      }
      if (rendered.appId !== policy.appId || rendered.tag !== REHEARSAL_TAG)
        fail(`${channel}: plan names another app or tag`)
      if (rendered.channel !== channel) fail(`${channel}: plan is for ${rendered.channel}`)
      if (Object.keys(rendered.channels).toSorted().join() !== ids.join())
        fail(`${channel}: plan does not cover every policy channel`)
      for (const [id, row] of Object.entries(rendered.channels)) {
        if (row.status !== 'planned') fail(`${channel}/${id}: ${row.status} ${row.reason ?? ''}`)
        const eligible = channel === 'stable' && (id === 'homebrew' || id === 'winget')
        if (Boolean(row.catalogEligible) !== eligible)
          fail(`${channel}/${id}: catalogEligible should be ${eligible}`)
        if (row.asset) {
          const source = assets.find((asset) => asset.name === row.asset!.name)
          if (!source || source.sha256 !== row.asset.sha256 || source.size !== row.asset.size)
            fail(`${channel}/${id}: asset differs from the manifest`)
          if (
            row.asset.url !== new URL(`${REHEARSAL_TAG}/${row.asset.name}`, policy.releaseBase).href
          )
            fail(`${channel}/${id}: asset URL is not the immutable release URL`)
        }
        for (const file of row.files ?? [])
          if (!existsSync(join(work, channel, id, file))) fail(`${channel}/${id}: ${file} missing`)
      }
      const token = String(policy.channels.homebrew?.token)
      const cask = join(
        work,
        channel,
        'homebrew',
        'Casks',
        `${token}${channel === 'daily' ? '@daily' : ''}.rb`
      )
      const dmg = assets.find((asset) => asset.name.endsWith('.dmg'))!
      if (!existsSync(cask) || !(await readFile(cask, 'utf8')).includes(`sha256 "${dmg.sha256}"`))
        fail(`${channel}: cask missing or not pinned to the DMG checksum`)
    }
    const dailyPolicy = join(work, 'daily.policy.json')
    const without = (suffix: string) => ({
      ...daily,
      artifacts: assets.filter((asset) => !asset.name.endsWith(suffix)),
    })
    // A payload only the package builders use fails just those channels...
    plan([
      dailyPolicy,
      await write('no-payload.json', without('.tar.zst')),
      join(work, 'no-payload'),
    ])
    const partial = await readPlan(join(work, 'no-payload'))
    const builders = new Set(
      Object.entries(policy.channels)
        .filter(([, row]) => String(row.artifact ?? '').endsWith('.tar.zst'))
        .map(([id]) => id)
    )
    if (
      !partial ||
      Object.entries(partial.channels).some(
        ([id, row]) => row.status !== (builders.has(id) ? 'failed' : 'planned')
      )
    )
      fail('a release without the .tar.zst payload should fail only the channels built from it')
    // ...while a missing direct download refuses the whole plan.
    const noDeb = plan([
      dailyPolicy,
      await write('no-deb.json', without('.deb')),
      join(work, 'no-deb'),
    ])
    if (noDeb.status === 0 || existsSync(join(work, 'no-deb', 'package-channels.json')))
      fail('a release without a required direct download should not be planned')
    const wrongApp = await write('wrong-app.json', {
      ...daily,
      identity: { ...daily.identity, appId: 'unrelated.fixture.app' },
    })
    if (plan([dailyPolicy, wrongApp, join(work, 'wrong-app')]).status === 0)
      fail('a manifest for another app should be refused')
    if (existsSync(join(work, 'wrong-app', 'package-channels.json')))
      fail('a refused manifest should leave no plan')
    if (fixtureFingerprint)
      console.error('pacman: rehearsed with a placeholder fingerprint (no key pinned yet)')
    return problems
  } finally {
    if (!out) await rm(work, { recursive: true, force: true })
  }
}

// Where each channel's files go once it is live, and the credential that publication needs.
const DESTINATIONS: Record<ChannelId, { publisher: string; credential?: string }> = {
  homebrew: { publisher: 'publish-tap: commit to the Adea tap', credential: 'HOMEBREW_TAP_TOKEN' },
  winget: { publisher: 'reviewed pull request to microsoft/winget-pkgs (never from CI)' },
  apt: {
    publisher: 'release feed upload under the APT repository',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  pacman: {
    publisher: 'release lane: publish_pacman_repo in scripts/desktop-release.sh',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  aur: {
    publisher: 'release lane: publish_arch in scripts/desktop-release.sh',
    credential: 'AUR_SSH_PRIVATE_KEY_B64',
  },
  rpm: {
    publisher: 'release feed upload of the built, signed RPM and repodata',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  flatpak: {
    publisher: 'flatpak-builder export to the Adea Flatpak repository',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
}

type PublishFile = { path: string; size: number; sha256: string }
export type PublishRow = {
  id: ChannelId
  state: State
  track: string
  repository: string
  publisher: string
  source: 'stage' | 'plan' | 'none'
  files: PublishFile[]
  action: 'would-publish' | 'blocked'
  blockedBy: string[]
}

async function describeFiles(dir: string, names: string[]) {
  const files: PublishFile[] = []
  for (const path of names) {
    const full = join(dir, path)
    files.push({ path, size: (await lstat(full)).size, sha256: await sha256File(full) })
  }
  return files
}

/**
 * The dry-run publisher: for every channel, what a publication of this stage would push and where,
 * with each file's size and SHA-256, and every gate still closed (channel not live, nothing staged,
 * no opt-in, no credential). It reads only the stage directory and the policies, sends nothing, and
 * writes `<stage-dir>/publish-plan.json`. Files the planner rendered but nothing signed or built yet
 * are listed with source `plan`; only `stage` files can be published.
 */
export async function publishPlan(
  stageDir: string,
  env: Record<string, string | undefined> = process.env,
  rollout?: Rollout
) {
  rollout ??= (await loadPolicies()).rollout
  const summary = await json<{ tag: string; phase: string; channels: Outcome[] }>(
    join(stageDir, 'channels.json')
  )
  const plan = await readPlan(join(stageDir, 'plan'))
  const rows: PublishRow[] = []
  for (const channel of rollout.channels) {
    const staged = summary.channels.find((row) => row.id === channel.id)
    const planned = plan?.channels[channel.id]
    const destination = DESTINATIONS[channel.id]
    let source: PublishRow['source'] = 'none'
    let files: PublishFile[] = []
    if (staged?.status === 'staged' && staged.files?.length) {
      source = 'stage'
      files = await describeFiles(join(stageDir, channel.id), staged.files)
    } else if (planned?.status === 'planned' && planned.files?.length) {
      source = 'plan'
      files = await describeFiles(join(stageDir, 'plan', channel.id), planned.files)
    }
    const blockedBy: string[] = []
    if (channel.state !== 'live')
      blockedBy.push(`channel is ${channel.state}: ${channel.waitingOn.join('; ')}`)
    if (source !== 'stage')
      blockedBy.push(
        staged?.reason
          ? `not staged: ${staged.reason}`
          : `not staged (${staged?.status ?? 'absent'})`
      )
    if (channel.id === 'winget') blockedBy.push('published only by a reviewed catalog pull request')
    if (channel.id === 'pacman' || channel.id === 'aur')
      blockedBy.push('published by the release lane, not this script')
    if (env.ADEA_CHANNELS_PUBLISH !== '1') blockedBy.push('ADEA_CHANNELS_PUBLISH is not 1')
    if (destination.credential && !env[destination.credential])
      blockedBy.push(`${destination.credential} is not set`)
    rows.push({
      id: channel.id,
      state: channel.state,
      track: channel.track,
      repository: channel.repository,
      publisher: destination.publisher,
      source,
      files,
      action: blockedBy.length ? 'blocked' : 'would-publish',
      blockedBy,
    })
  }
  const result = {
    schema: 'adea-channel-publish-plan/v1',
    tag: summary.tag,
    phase: summary.phase,
    dryRun: true,
    channels: rows,
  }
  await writeFile(join(stageDir, 'publish-plan.json'), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

/** Pushes a staged cask to the Adea tap. Live channel, explicit opt-in and token required. */
export async function publishTap(
  stageDir: string,
  env: Record<string, string | undefined> = process.env,
  rollout?: Rollout
) {
  rollout ??= (await loadPolicies()).rollout
  const channel = rollout.channels.find((row) => row.id === 'homebrew')!
  if (channel.state !== 'live') return { status: 'skipped', reason: 'Homebrew is not live' }
  if (env.ADEA_CHANNELS_PUBLISH !== '1')
    return { status: 'skipped', reason: 'ADEA_CHANNELS_PUBLISH is not 1' }
  const token = env.HOMEBREW_TAP_TOKEN
  if (!token) return { status: 'skipped', reason: 'HOMEBREW_TAP_TOKEN is not set' }
  const summary = await json<{ tag: string; channels: Outcome[] }>(join(stageDir, 'channels.json'))
  const staged = summary.channels.find((row) => row.id === 'homebrew')
  if (staged?.status !== 'staged') return { status: 'skipped', reason: 'no staged cask' }
  const work = await mkdtemp(join(tmpdir(), 'adea-tap-'))
  // The token reaches git only through its environment, as an HTTP header.
  const gitEnv = {
    PATH: process.env.PATH ?? '',
    HOME: work,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`,
    // GitLab rejects a push whose committer is not a verified email of the token's user, so the
    // tap commit carries the repository's agreed identity rather than a synthetic release address.
    GIT_AUTHOR_NAME: 'A. Mahoney-Fernandes',
    GIT_AUTHOR_EMAIL: 'noreply@andrewmf.com',
    GIT_COMMITTER_NAME: 'A. Mahoney-Fernandes',
    GIT_COMMITTER_EMAIL: 'noreply@andrewmf.com',
  }
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: join(work, 'tap'), env: gitEnv, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args[0]} failed`)
    return result.stdout
  }
  try {
    const clone = spawnSync(
      'git',
      ['clone', '--depth', '1', channel.repository, join(work, 'tap')],
      {
        env: gitEnv,
        encoding: 'utf8',
      }
    )
    if (clone.status !== 0) throw new Error('could not clone the tap')
    for (const file of staged.files ?? []) {
      await mkdir(dirname(join(work, 'tap', file)), { recursive: true })
      await cp(join(stageDir, 'homebrew', file), join(work, 'tap', file))
    }
    git(['add', '--all'])
    if (!git(['status', '--porcelain'])) return { status: 'unchanged' }
    git(['commit', '--quiet', '-m', `adea ${summary.tag.slice(1)}`])
    git(['push', '--quiet', 'origin', 'HEAD'])
    return { status: 'published', tag: summary.tag }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** Runs one command line; returns the process exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv
  const option = (name: string) => {
    const at = args.indexOf(name)
    return at === -1 ? undefined : args[at + 1]
  }
  try {
    if (command === 'check') {
      const problems = checkPolicies(await loadPolicies())
      for (const problem of problems) console.error(problem)
      return problems.length ? 1 : 0
    }
    if (command === 'commands') {
      console.log(JSON.stringify(liveCommands((await loadPolicies()).rollout), null, 2))
      return 0
    }
    if (command === 'stage' && args[0] && args[1]) {
      const { rollout } = await loadPolicies()
      const receipts = option('--receipts')
      const summary = await stage({
        tag: args[0],
        out: resolve(args[1]),
        phase: option('--phase') ?? 'preflight',
        feed: option('--feed') ?? rollout.feed,
        receipts: receipts && resolve(receipts),
      })
      for (const row of summary.channels)
        console.log(`${row.id}: ${row.status}${row.reason ? ` (${row.reason})` : ''}`)
      return summary.channels.some((row) => row.status === 'failed') ? 1 : 0
    }
    if (command === 'rehearse') {
      const problems = await rehearse(args[0] && resolve(args[0]))
      for (const problem of problems) console.error(problem)
      if (!problems.length) console.log('PASS: every package channel plans from Daily and Stable')
      return problems.length ? 1 : 0
    }
    if (command === 'publish' && args[0]) {
      const stageDir = resolve(args[0])
      const plan = await publishPlan(stageDir)
      for (const row of plan.channels)
        console.log(
          `${row.id}: ${row.action} (${row.source}, ${row.files.length} files)${
            row.blockedBy.length ? `: ${row.blockedBy.join('; ')}` : ''
          }`
        )
      if (!args.includes('--execute')) {
        console.log('dry run: nothing published (pass --execute to publish open channels)')
        return 0
      }
      // Homebrew is the one channel this script publishes; the rest stay with their publishers.
      const homebrew = plan.channels.find((row) => row.id === 'homebrew')
      if (homebrew?.action === 'would-publish')
        console.log(JSON.stringify(await publishTap(stageDir)))
      return 0
    }
    if (command === 'publish-tap' && args[0]) {
      console.log(JSON.stringify(await publishTap(resolve(args[0]))))
      return 0
    }
    console.error(
      'Usage: package-channels.ts check | commands | stage <tag> <out> [--phase preflight|published-stable] [--feed <url|dir>] [--receipts <dir>] | publish <stage-dir> [--execute] | publish-tap <stage-dir> | rehearse [<out>]'
    )
    return 2
  } catch (error) {
    console.error(String((error as Error).message ?? error))
    return 1
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
