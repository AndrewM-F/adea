#!/usr/bin/env bun
// Package-manager channels for the Adea desktop app (adea#291). The rollout itself is shared
// Framework tooling (app-framework#12): `adea-release channel-rollout` in
// @adea-ai/app-framework-release-tools checks apps/desktop/release-policy/channel-rollout.json
// against the other policies, stages every channel from the exact release manifest the feed
// serves, rehearses the planner offline and pushes a staged cask to the tap. This file keeps
// Adea's entry points and exports and adds no logic of its own.
//
//   bun scripts/release/package-channels.ts check
//   bun scripts/release/package-channels.ts commands
//   bun scripts/release/package-channels.ts stage <tag> <new-output-dir> [--phase preflight|published-stable]
//       [--feed <https base or local directory>] [--receipts <directory>]
//   bun scripts/release/package-channels.ts publish <stage-output-dir> [--execute]
//       Dry run by default: writes <stage-output-dir>/publish-plan.json with what every channel
//       would push, where, and which gates are still closed. --execute publishes only the open
//       Homebrew channel (through publish-tap); the others keep their own publishers.
//   bun scripts/release/package-channels.ts publish-tap <stage-output-dir>
//   bun scripts/release/package-channels.ts rehearse [<new-output-dir>]
//
// Environment (names set in channel-rollout.json; all optional, a channel without its input is
// reported as skipped): ADEA_PACKAGING_GPG_KEY_B64, ADEA_PACKAGING_KEY_FINGERPRINT,
// ADEA_CHANNELS_PUBLISH=1 and HOMEBREW_TAP_TOKEN (publish-tap only).
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const root = resolve(import.meta.dir, '../..')
export const rolloutPath = join(root, 'apps/desktop/release-policy/channel-rollout.json')
const toolsDir = join(root, 'apps/desktop/node_modules/@adea-ai/app-framework-release-tools')

export const CHANNEL_IDS = ['homebrew', 'winget', 'apt', 'pacman', 'aur', 'rpm', 'flatpak'] as const
export type ChannelId = (typeof CHANNEL_IDS)[number]
type Env = Record<string, string | undefined>
type FetchReleaseTag = (url: URL, init: RequestInit) => Promise<Response>
type Outcome = {
  id: ChannelId
  state: string
  track: string
  status: string
  reason?: string
  files?: string[]
}
type Summary = {
  schema: string
  tag: string
  phase: string
  catalogSourceSha?: string
  planner: { status: string }
  channels: Outcome[]
  commands: unknown[]
}
export type RolloutChannel = {
  id: ChannelId
  name: string
  platform: string
  track: 'stable' | 'daily'
  state: 'live' | 'staged' | 'deferred'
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
export type Rollout = {
  schema: string
  feed: string
  channels: RolloutChannel[]
  [key: string]: unknown
}
type Policies = {
  directory: string
  rollout: Rollout
  policy: Record<string, unknown>
  catalog: Record<string, Record<string, string>>
  apt: Record<string, string>
  release: Record<string, unknown>
}
type LiveCommand = {
  id: ChannelId
  name: string
  platform: string
  track: string
  setup: string[]
  install: string
  upgrade: string
  uninstall: string
}
type Tools = {
  loadRolloutPolicies: (path: string) => Promise<Policies>
  checkRollout: (policies: Policies) => Promise<string[]>
  checkRolloutPolicies: (policies: Policies) => string[]
  liveChannelCommands: (rollout: Rollout) => LiveCommand[]
  stageChannels: (
    options: {
      rolloutPath: string
      tag: string
      out: string
      phase: string
      feed?: string
      receipts?: string
    },
    env?: Env,
    fetchTag?: FetchReleaseTag
  ) => Promise<Summary>
  rehearseChannels: (rolloutPath: string, out?: string) => Promise<string[]>
  publishTap: (
    rolloutPath: string,
    stageDir: string,
    env?: Env,
    policies?: Pick<Policies, 'rollout' | 'release'>
  ) => Promise<Record<string, unknown>>
}

/** Whether the installed release-tools has the shared channel rollout (app-framework#12). */
export function hasPlanner(dir = toolsDir): boolean {
  return existsSync(join(dir, 'dist/index.js'))
}

const installed = hasPlanner()
  ? ((await import(join(toolsDir, 'dist/index.js'))) as Partial<Tools>)
  : {}
const tools = (): Tools => {
  if (typeof installed.stageChannels !== 'function')
    throw new Error(`release-tools with channel-rollout is not installed at ${toolsDir}`)
  return installed as Tools
}

export const loadPolicies = () => tools().loadRolloutPolicies(rolloutPath)
/** Problems with the channel policies; empty when they agree with each other. */
export const checkPolicies = (policies: Policies) => tools().checkRolloutPolicies(policies)
/** The copyable commands for every live channel, as the download page shows them. */
export const liveCommands = (rollout: Rollout) => tools().liveChannelCommands(rollout)

export function stage(
  options: Readonly<{ tag: string; out: string; phase: string; feed?: string; receipts?: string }>,
  env: Env = process.env,
  fetchTag: FetchReleaseTag = fetch
) {
  return tools().stageChannels({ rolloutPath, ...options }, env, fetchTag)
}

export async function rehearse(out?: string, dir = toolsDir): Promise<string[]> {
  if (!hasPlanner(dir)) return [`release-tools not installed at ${dir}`]
  return tools().rehearseChannels(rolloutPath, out)
}

type State = RolloutChannel['state']
type PlanRow = { status: string; reason?: string; files?: string[] }
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T
const readPlan = async (dir: string) =>
  existsSync(join(dir, 'package-channels.json'))
    ? json<{ channels: Record<string, PlanRow> }>(join(dir, 'package-channels.json'))
    : undefined
const sha256File = async (path: string) => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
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
    publisher: 'release lane: publish_pacman_repo in scripts/release/desktop-release.sh',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  aur: {
    publisher: 'release lane: publish_arch in scripts/release/desktop-release.sh',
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
export async function publishTap(stageDir: string, env: Env = process.env, rollout?: Rollout) {
  const policies = rollout ? { ...(await loadPolicies()), rollout } : undefined
  return tools().publishTap(rolloutPath, stageDir, env, policies)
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
      const problems = await tools().checkRollout(await loadPolicies())
      for (const problem of problems) console.error(problem)
      return problems.length ? 1 : 0
    }
    if (command === 'commands') {
      console.log(JSON.stringify(liveCommands((await loadPolicies()).rollout), null, 2))
      return 0
    }
    if (command === 'stage' && args[0] && args[1]) {
      const receipts = option('--receipts')
      const feed = option('--feed')
      const summary = await stage({
        tag: args[0],
        out: resolve(args[1]),
        phase: option('--phase') ?? 'preflight',
        ...(feed ? { feed: feed.startsWith('https://') ? feed : resolve(feed) } : {}),
        ...(receipts ? { receipts: resolve(receipts) } : {}),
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
