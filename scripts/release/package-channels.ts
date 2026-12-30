#!/usr/bin/env bun
// Package-manager channels for the Adea desktop app (adea#291). The rollout itself is shared
// Framework tooling (app-framework#12): `adea-release channel-rollout` in
// @adea-ai/app-framework-release-tools checks apps/desktop/release-policy/channel-rollout.json
// against the other policies, stages every channel from the exact release manifest the feed
// serves, rehearses the planner offline, pushes a staged cask to the tap or a staged manifest to
// the Scoop bucket, and plans the WinGet pull request from the fork. This file keeps
// Adea's entry points and exports and adds no logic of its own.
//
//   bun scripts/release/package-channels.ts check
//   bun scripts/release/package-channels.ts commands
//   bun scripts/release/package-channels.ts stage <tag> <new-output-dir> [--phase preflight|published-stable]
//       [--feed <https base or local directory>] [--receipts <directory>]
//   bun scripts/release/package-channels.ts publish <stage-output-dir> [--execute]
//       Dry run by default: writes <stage-output-dir>/publish-plan.json with what every channel
//       would push, where, and which gates are still closed. --execute publishes only the open
//       Homebrew and Scoop channels (through publish-tap and publish-scoop); the others keep
//       their own publishers.
//   bun scripts/release/package-channels.ts publish-tap <stage-output-dir>
//   bun scripts/release/package-channels.ts publish-scoop <stage-output-dir>
//   bun scripts/release/package-channels.ts publish-winget <stage-output-dir> [--execute]
//       Plans the winget-pkgs pull request from wingetFork; --execute opens it only when every
//       gate is open (live channel, published Stable, fork, opt-in, token and committer).
//   bun scripts/release/package-channels.ts rehearse [<new-output-dir>]
//
// Environment (names set in channel-rollout.json; all optional, a channel without its input is
// reported as skipped): ADEA_PACKAGING_GPG_KEY_B64, ADEA_PACKAGING_KEY_FINGERPRINT,
// ADEA_CHANNELS_PUBLISH=1, HOMEBREW_TAP_TOKEN or HOMEBREW_TAP_DEPLOY_KEY_B64 (publish-tap only),
// SCOOP_BUCKET_TOKEN or SCOOP_BUCKET_DEPLOY_KEY_B64 (publish-scoop only) and WINGET_GITHUB_TOKEN
// (publish-winget only). A *_DEPLOY_KEY_B64 is the base64 of a write deploy key's OpenSSH private
// key (one line, so it fits a masked CI variable); it is used over SSH when no token is set.
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

export const root = resolve(import.meta.dir, '../..')
export const rolloutPath = join(root, 'apps/desktop/release-policy/channel-rollout.json')
const toolsDir = join(root, 'apps/desktop/node_modules/@adea-ai/app-framework-release-tools')

export const CHANNEL_IDS = [
  'homebrew',
  'winget',
  'apt',
  'pacman',
  'aur',
  'rpm',
  'flatpak',
  'scoop',
] as const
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
  wingetFork?: string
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
  publishBucket: (
    rolloutPath: string,
    stageDir: string,
    env?: Env,
    policies?: Pick<Policies, 'rollout' | 'release'>
  ) => Promise<Record<string, unknown>>
  publishWinget: (
    rolloutPath: string,
    stageDir: string,
    options?: { env?: Env; execute?: boolean }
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
  const feed =
    options.feed?.startsWith('https://') && !options.feed.endsWith('/')
      ? `${options.feed}/`
      : options.feed
  return tools().stageChannels(
    { rolloutPath, ...options, ...(feed ? { feed } : {}) },
    env,
    fetchTag
  )
}

export async function rehearse(out?: string, dir = toolsDir): Promise<string[]> {
  if (!hasPlanner(dir)) return [`release-tools not installed at ${dir}`]
  return tools().rehearseChannels(rolloutPath, out)
}

type State = RolloutChannel['state']
type PlanRow = { status: string; reason?: string; files?: string[] }
const json = <T>(path: string): Effect.Effect<T, HostOperationFailure> =>
  hostNative(() => readFile(path, 'utf8')).pipe(
    Effect.flatMap((text) => hostSync(() => JSON.parse(text) as T))
  )
const readPlan = (dir: string) =>
  hostSync(() => existsSync(join(dir, 'package-channels.json'))).pipe(
    Effect.flatMap((present) =>
      present
        ? json<{ channels: Record<string, PlanRow> }>(join(dir, 'package-channels.json'))
        : Effect.succeed(undefined)
    )
  )
/** The file's stream is destroyed if hashing is interrupted, so no descriptor outlives the plan. */
const sha256File = (path: string) =>
  hostNative(async (signal) => {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
    return hash.digest('hex')
  })

// Where each channel's files go once it is live, and the credential that publication needs (any
// one of the names, where there are several).
const DESTINATIONS: Record<ChannelId, { publisher: string; credential?: string | string[] }> = {
  homebrew: {
    publisher: 'publish-tap: commit to the Adea tap',
    credential: ['HOMEBREW_TAP_TOKEN', 'HOMEBREW_TAP_DEPLOY_KEY_B64'],
  },
  winget: {
    publisher: 'publish-winget: pull request to microsoft/winget-pkgs from wingetFork',
    credential: 'WINGET_GITHUB_TOKEN',
  },
  scoop: {
    publisher: 'publish-scoop: commit to the Adea Scoop bucket',
    credential: ['SCOOP_BUCKET_TOKEN', 'SCOOP_BUCKET_DEPLOY_KEY_B64'],
  },
  apt: {
    publisher: 'linux-package-feeds job: scripts/release/linux-package-feeds.sh',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  pacman: {
    publisher: 'linux-package-feeds job: scripts/release/linux-package-feeds.sh',
    credential: 'ADEA_PACKAGING_GPG_KEY_B64',
  },
  aur: {
    publisher: 'release lane: publish_arch in scripts/release/desktop-release.sh',
    credential: 'AUR_SSH_PRIVATE_KEY_B64',
  },
  rpm: {
    publisher: 'linux-package-feeds job: scripts/release/linux-package-feeds.sh',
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

function describeFiles(dir: string, names: string[]) {
  return Effect.gen(function* () {
    const files: PublishFile[] = []
    for (const path of names) {
      const full = join(dir, path)
      const { size } = yield* hostNative(() => lstat(full))
      files.push({ path, size, sha256: yield* sha256File(full) })
    }
    return files
  })
}

/**
 * The dry-run publisher: for every channel, what a publication of this stage would push and where,
 * with each file's size and SHA-256, and every gate still closed (channel not live, nothing staged,
 * no opt-in, no credential). It reads only the stage directory and the policies, sends nothing, and
 * writes `<stage-dir>/publish-plan.json`. Files the planner rendered but nothing signed or built yet
 * are listed with source `plan`; only `stage` files can be published.
 */
export function publishPlanEffect(
  stageDir: string,
  env: Record<string, string | undefined> = process.env,
  given?: Rollout
) {
  return Effect.gen(function* () {
    const rollout = given ?? (yield* hostNative(() => loadPolicies())).rollout
    const summary = yield* json<{ tag: string; phase: string; channels: Outcome[] }>(
      join(stageDir, 'channels.json')
    )
    const plan = yield* readPlan(join(stageDir, 'plan'))
    const rows: PublishRow[] = []
    for (const channel of rollout.channels) {
      const staged = summary.channels.find((row) => row.id === channel.id)
      const planned = plan?.channels[channel.id]
      const destination = DESTINATIONS[channel.id]
      let source: PublishRow['source'] = 'none'
      let files: PublishFile[] = []
      if (staged?.status === 'staged' && staged.files?.length) {
        source = 'stage'
        files = yield* describeFiles(join(stageDir, channel.id), staged.files)
      } else if (planned?.status === 'planned' && planned.files?.length) {
        source = 'plan'
        files = yield* describeFiles(join(stageDir, 'plan', channel.id), planned.files)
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
      if (channel.id === 'winget') {
        if (!rollout.wingetFork) blockedBy.push('no wingetFork')
        if (summary.phase !== 'published-stable')
          blockedBy.push('the catalog takes only a published Stable')
      }
      if (channel.id === 'aur') blockedBy.push('published by the release lane, not this script')
      if (channel.id === 'apt' || channel.id === 'rpm' || channel.id === 'pacman')
        blockedBy.push('published by the linux-package-feeds job, not this script')
      if (env.ADEA_CHANNELS_PUBLISH !== '1') blockedBy.push('ADEA_CHANNELS_PUBLISH is not 1')
      const credentials = [destination.credential ?? []].flat()
      if (credentials.length && !credentials.some((name) => env[name]))
        blockedBy.push(`${credentials.join(' or ')} is not set`)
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
    yield* hostNative(() =>
      writeFile(join(stageDir, 'publish-plan.json'), `${JSON.stringify(result, null, 2)}\n`)
    )
    return result
  })
}

/** Promise form of {@link publishPlanEffect}, for callers outside Effect. */
export function publishPlan(
  stageDir: string,
  env: Record<string, string | undefined> = process.env,
  rollout?: Rollout
) {
  return runHostEffect(publishPlanEffect(stageDir, env, rollout))
}

/** Pushes a staged cask to the Adea tap. Live channel, explicit opt-in and token required. */
export async function publishTap(stageDir: string, env: Env = process.env, rollout?: Rollout) {
  const policies = rollout ? { ...(await loadPolicies()), rollout } : undefined
  return tools().publishTap(rolloutPath, stageDir, env, policies)
}

/** Pushes a staged Scoop manifest to the Adea bucket. Live channel, opt-in and token required. */
export async function publishScoop(stageDir: string, env: Env = process.env, rollout?: Rollout) {
  const policies = rollout ? { ...(await loadPolicies()), rollout } : undefined
  return tools().publishBucket(rolloutPath, stageDir, env, policies)
}

/**
 * Plans the winget-pkgs pull request from wingetFork; with execute, opens it only when every gate
 * is open (live channel, published Stable, fork, opt-in, token and committer).
 */
export function publishWinget(stageDir: string, execute = false, env: Env = process.env) {
  return tools().publishWinget(rolloutPath, stageDir, { env, execute })
}

/** Runs one command line; its value is the process exit code. */
export function mainEffect(argv: readonly string[]): Effect.Effect<number> {
  const [command, ...args] = argv
  const option = (name: string) => {
    const at = args.indexOf(name)
    return at === -1 ? undefined : args[at + 1]
  }
  return Effect.gen(function* () {
    if (command === 'check') {
      const policies = yield* hostNative(() => loadPolicies())
      const problems = yield* hostNative(() => tools().checkRollout(policies))
      for (const problem of problems) console.error(problem)
      return problems.length ? 1 : 0
    }
    if (command === 'commands') {
      const { rollout } = yield* hostNative(() => loadPolicies())
      console.log(JSON.stringify(liveCommands(rollout), null, 2))
      return 0
    }
    if (command === 'stage' && args[0] && args[1]) {
      const receipts = option('--receipts')
      const feed = option('--feed')
      const summary = yield* hostNative((signal) =>
        stage(
          {
            tag: args[0],
            out: resolve(args[1]),
            phase: option('--phase') ?? 'preflight',
            ...(feed ? { feed: feed.startsWith('https://') ? feed : resolve(feed) } : {}),
            ...(receipts ? { receipts: resolve(receipts) } : {}),
          },
          process.env,
          // The release-tag lookup is cancelled with the command.
          (url, init) => fetch(url, { ...init, signal: init.signal ?? signal })
        )
      )
      for (const row of summary.channels)
        console.log(`${row.id}: ${row.status}${row.reason ? ` (${row.reason})` : ''}`)
      return summary.channels.some((row) => row.status === 'failed') ? 1 : 0
    }
    if (command === 'rehearse') {
      const problems = yield* hostNative(() => rehearse(args[0] && resolve(args[0])))
      for (const problem of problems) console.error(problem)
      if (!problems.length) console.log('PASS: every package channel plans from Daily and Stable')
      return problems.length ? 1 : 0
    }
    if (command === 'publish' && args[0]) {
      const stageDir = resolve(args[0])
      const plan = yield* publishPlanEffect(stageDir)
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
      // Homebrew and Scoop are the channels this script publishes; WinGet goes through
      // publish-winget and the rest stay with their own publishers.
      const open = (id: ChannelId) =>
        plan.channels.find((row) => row.id === id)?.action === 'would-publish'
      if (open('homebrew'))
        console.log(JSON.stringify(yield* hostNative(() => publishTap(stageDir))))
      if (open('scoop'))
        console.log(JSON.stringify(yield* hostNative(() => publishScoop(stageDir))))
      return 0
    }
    if (command === 'publish-tap' && args[0]) {
      console.log(JSON.stringify(yield* hostNative(() => publishTap(resolve(args[0])))))
      return 0
    }
    if (command === 'publish-scoop' && args[0]) {
      console.log(JSON.stringify(yield* hostNative(() => publishScoop(resolve(args[0])))))
      return 0
    }
    if (command === 'publish-winget' && args[0]) {
      console.log(
        JSON.stringify(
          yield* hostNative(() => publishWinget(resolve(args[0]), args.includes('--execute')))
        )
      )
      return 0
    }
    console.error(
      'Usage: package-channels.ts check | commands | stage <tag> <out> [--phase preflight|published-stable] [--feed <url|dir>] [--receipts <dir>] | publish <stage-dir> [--execute] | publish-tap <stage-dir> | publish-scoop <stage-dir> | publish-winget <stage-dir> [--execute] | rehearse [<out>]'
    )
    return 2
  }).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        const error = failure instanceof HostOperationFailure ? failure.original : failure
        console.error(String((error as Error).message ?? error))
        return 1
      })
    )
  )
}

/** Runs one command line; returns the process exit code. */
export function main(argv: readonly string[]): Promise<number> {
  return runHostEffect(mainEffect(argv))
}

if (import.meta.main) {
  let code = 1
  await runHostMain(
    mainEffect(process.argv.slice(2)).pipe(
      Effect.map((exit) => {
        code = exit
      })
    )
  )
  // Release-tools may leave handles open (keep-alive sockets); the command's code ends the run.
  process.exit(process.exitCode ?? code)
}
