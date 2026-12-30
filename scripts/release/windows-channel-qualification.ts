#!/usr/bin/env bun
// Windows package-channel qualification (adea#291). The hosted windows-2025 runner
// exercises Server smoke checks. Only a Windows workstation can establish client coverage.
// WinGet still requires Windows 11, independently of the unsigned installer policy.
//
//   bun scripts/release/windows-channel-qualification.ts plan <tag|daily> <out> [--previous <tag>]
//       Any OS. Writes the Scoop manifest and the WinGet manifests the channel planner makes for
//       the tag (and the previous tag, for the upgrade run), from the feed's release.json.
//   bun scripts/release/windows-channel-qualification.ts run <tag|daily> <out> [--previous <tag>]
//       Windows only. Plans, then installs, launches, upgrades and uninstalls with the real
//       package managers, and writes <out>/receipts/scoop.json and <out>/receipts/winget.json.
//   bun scripts/release/windows-channel-qualification.ts fetch-receipts <tag> <dir>
//       Any OS (the GitLab Stable job). Downloads the newest windows-channel-receipts-<tag>
//       artifact from the GitHub mirror with WINGET_GITHUB_TOKEN and writes its two receipts to
//       <dir>. Exit 1 when there is none, so the caller can stage without them.
//
// The receipts are the inputs `package-channels.ts stage --receipts` reads: scoop.json is
// `{ tag, passed, asset }` for the portable .tar.zst, and winget.json is a stable-catalog.v1
// receipt for the standalone Setup.exe. A failed check is recorded as false, never skipped.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { loadPolicies, rolloutPath } from './package-channels.ts'

export const MIRROR = 'andrewm-f/adea'
export const ARTIFACT_PREFIX = 'windows-channel-receipts-'
const TAG = /^v(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})$/
const SHA = /^[0-9a-f]{40}$/

export type Asset = { name: string; size: number; sha256: string }
type Release = { tag?: string; assets?: Asset[]; [key: string]: unknown }
type File = { path: string; contents: string }
export type Plan = {
  tag: string
  sourceSha: string
  scoop: Asset
  winget: Asset
  scoopManifest: File
  wingetFiles: File[]
}

/** Parses a release tag into a comparable triple; undefined when it is not a release tag. */
export function version(tag: string): [number, number, number] | undefined {
  const match = TAG.exec(tag)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

const compare = (a: [number, number, number], b: [number, number, number]) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** The ledger's releases older than tag, newest first, for the upgrade run. */
export function previousTags(ledger: unknown, tag: string): string[] {
  const current = version(tag)
  const rows = (ledger as { releases?: unknown } | null)?.releases
  if (!current || !Array.isArray(rows)) return []
  return rows
    .map((row) => (row as { tag?: unknown }).tag)
    .filter((t): t is string => typeof t === 'string' && !!version(t))
    .filter((t) => compare(version(t)!, current) < 0)
    .toSorted((a, b) => compare(version(b)!, version(a)!))
}

/** The one release asset with this name, checked. */
export function assetOf(release: Release, name: string): Asset {
  const rows = (release.assets ?? []).filter((row) => row.name === name)
  const row = rows[0]
  if (
    rows.length !== 1 ||
    !row ||
    !Number.isSafeInteger(row.size) ||
    row.size <= 0 ||
    !/^[0-9a-f]{64}$/.test(row.sha256)
  )
    throw new Error(`${release.tag} does not list exactly one valid ${name}`)
  return { name: row.name, size: row.size, sha256: row.sha256 }
}

/** What one native run observed; every field is what the check saw, not what was hoped for. */
export type Observed = {
  host: string
  windows: { caption: string; productType: number; build: number; architecture: string }
  scoop: { installed: boolean; shim: boolean; managerMarker: boolean; uninstalled: boolean }
  winget: {
    freshInstall: boolean
    launch: boolean
    upgrade: boolean | null
    profileRetained: boolean | null
    managerOwnsUpdates: boolean
    unattended: boolean
    uninstall: boolean
    authenticode: boolean
  }
  /** Setup.exe run by hand over an Adea that is still open. */
  setup: { overOpenApp: boolean; uninstall: boolean }
}

// Win32_OperatingSystem.ProductType is 1 for workstations. Server 2025 and
// Windows 11 share build 26100, so the build alone cannot identify a client.
function clientVersion(os: Observed['windows'] | undefined): 10 | 11 | undefined {
  if (
    os?.productType !== 1 ||
    os.architecture !== 'X64' ||
    !Number.isSafeInteger(os.build) ||
    os.build < 10240
  )
    return undefined
  return os.build >= 22000 ? 11 : 10
}

/** The Scoop receipt `stage --receipts` reads: passing only when every Scoop check held. */
export function scoopReceipt(plan: Pick<Plan, 'tag' | 'scoop'>, seen: Observed) {
  const { installed, shim, managerMarker, uninstalled } = seen.scoop
  return {
    schema: 'adea/scoop-qualification/v1',
    tag: plan.tag,
    passed:
      clientVersion(seen.windows) !== undefined &&
      installed &&
      shim &&
      managerMarker &&
      uninstalled,
    asset: plan.scoop,
    host: seen.host,
    windows: seen.windows,
    checks: seen.scoop,
  }
}

/** Record the observed client only. Without a predecessor no upgrade is proven. */
export function wingetReceipt(plan: Pick<Plan, 'tag' | 'sourceSha' | 'winget'>, seen: Observed) {
  const w = seen.winget
  return {
    schema: 'stable-catalog.v1',
    tag: plan.tag,
    channel: 'winget',
    platform: 'windows-x64',
    sourceSha: plan.sourceSha,
    asset: plan.winget,
    host: seen.host,
    windows: seen.windows,
    freshInstall: w.freshInstall,
    launch: w.launch,
    upgrade: w.upgrade === true,
    profileRetained: w.profileRetained === true,
    managerOwnsUpdates: w.managerOwnsUpdates,
    windows11: clientVersion(seen.windows) === 11,
    ...(clientVersion(seen.windows) === 10 ? { windows10: true } : {}),
    unattended: w.unattended,
    uninstall: w.uninstall,
    authenticode: w.authenticode,
  }
}

export function wingetPassed(receipt: ReturnType<typeof wingetReceipt>): boolean {
  return (
    receipt.windows11 &&
    receipt.freshInstall &&
    receipt.launch &&
    receipt.upgrade &&
    receipt.profileRetained &&
    receipt.managerOwnsUpdates &&
    receipt.unattended &&
    receipt.uninstall
  )
}

/**
 * Whether the install, launch, upgrade and uninstall checks held on whatever Windows ran them. The
 * hosted runner is a Server, so its receipts never pass; this is what its job can still report.
 */
export function smokePassed({ scoop, winget, setup }: Observed): boolean {
  const { authenticode: _unsigned, ...checks } = winget
  return [...Object.values(scoop), ...Object.values(checks), ...Object.values(setup)].every(
    (held) => held === true
  )
}

/**
 * Picks the newest unexpired artifact named exactly for tag from a GitHub artifacts listing. A run
 * of a fork's pull request lists its artifacts here too, so only the mirror's own commits count.
 */
export function pickArtifact(
  listing: unknown,
  tag: string
): { id: number; url: string } | undefined {
  const rows = (listing as { artifacts?: unknown } | null)?.artifacts
  if (!Array.isArray(rows)) return undefined
  const usable = rows
    .map(
      (row) =>
        row as {
          id?: unknown
          name?: unknown
          expired?: unknown
          archive_download_url?: unknown
          created_at?: unknown
          workflow_run?: { repository_id?: unknown; head_repository_id?: unknown } | null
        }
    )
    .filter(
      (row) =>
        row.name === ARTIFACT_PREFIX + tag &&
        row.expired === false &&
        typeof row.workflow_run?.repository_id === 'number' &&
        row.workflow_run.head_repository_id === row.workflow_run.repository_id &&
        typeof row.id === 'number' &&
        typeof row.archive_download_url === 'string' &&
        row.archive_download_url.startsWith(
          `https://api.github.com/repos/${MIRROR}/actions/artifacts/`
        )
    )
    .toSorted((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  const row = usable[0]
  return row ? { id: row.id as number, url: row.archive_download_url as string } : undefined
}

/** A downloaded receipt is kept only if it is the right kind for exactly this tag. */
export function acceptReceipt(name: string, value: unknown, tag: string): boolean {
  const doc = value as {
    tag?: unknown
    schema?: unknown
    channel?: unknown
    windows?: Observed['windows']
    windows11?: unknown
  } | null
  // Legacy receipts inferred client coverage from Server build numbers.
  if (!doc || doc.tag !== tag || !clientVersion(doc.windows)) return false
  if (name === 'scoop.json') return doc.schema === 'adea/scoop-qualification/v1'
  if (name === 'winget.json')
    return (
      doc.schema === 'stable-catalog.v1' &&
      doc.channel === 'winget' &&
      doc.windows11 === true &&
      clientVersion(doc.windows) === 11
    )
  return false
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: 'application/json', ...headers } })
  if (!response.ok) throw new Error(`GET ${url.split('?')[0]} returned ${response.status}`)
  return response.json()
}

async function resolveTag(feed: string, requested: string): Promise<string> {
  const tag =
    requested === 'daily'
      ? String(((await getJson(`${feed}channels/daily.json`)) as Release).tag)
      : requested
  if (!version(tag)) throw new Error(`Not a release tag: ${tag}`)
  return tag
}

async function sourceShaOf(protectedTags: string, tag: string): Promise<string> {
  const doc = (await getJson(new URL(encodeURIComponent(tag), protectedTags).href)) as {
    commit?: { id?: unknown }
  }
  const sha = doc.commit?.id
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error(`No source commit for ${tag}`)
  return sha
}

/** Plans one tag's Scoop and WinGet files with the shared channel planner. */
async function planTag(tag: string): Promise<Plan> {
  const policies = (await loadPolicies()) as unknown as {
    rollout: { feed: string; protectedTags: string; channels: { id: string; asset: string }[] }
    policy: unknown
  }
  const { feed, protectedTags } = policies.rollout
  const release = (await getJson(`${feed}${tag}/release.json`)) as Release
  if (release.tag !== tag) throw new Error(`release.json does not describe ${tag}`)
  const name = (id: string) =>
    policies.rollout.channels.find((row) => row.id === id)!.asset.replace('{tag}', tag)
  const toolsEntry = join(
    dirname(rolloutPath),
    '../node_modules/@adea-ai/app-framework-release-tools/dist/index.js'
  )
  const { planPackageChannels } = (await import(toolsEntry)) as {
    planPackageChannels: (input: { policy: unknown; manifest: unknown; channels: string[] }) => {
      channels: Record<string, { status: string; reason?: string; files?: File[] }>
    }
  }
  const planned = planPackageChannels({
    policy: policies.policy,
    manifest: { ...release, channel: 'stable' },
    channels: ['scoop', 'winget'],
  }).channels
  for (const id of ['scoop', 'winget'])
    if (planned[id]?.status !== 'planned') throw new Error(`${id}: ${planned[id]?.reason}`)
  return {
    tag,
    sourceSha: await sourceShaOf(protectedTags, tag),
    scoop: assetOf(release, name('scoop')),
    winget: assetOf(release, name('winget')),
    scoopManifest: planned.scoop!.files![0]!,
    wingetFiles: planned.winget!.files!,
  }
}

/** Writes a plan's manifests; answers where the package managers find them. */
export function writePlan(plan: Plan, dir: string) {
  const files = [plan.scoopManifest, ...plan.wingetFiles]
  for (const file of files) {
    const path = join(dir, plan.tag, file.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.contents)
  }
  return {
    scoopManifest: join(dir, plan.tag, plan.scoopManifest.path),
    wingetDir: dirname(join(dir, plan.tag, plan.wingetFiles[0]!.path)),
  }
}

async function fetchReceipts(tag: string, dir: string): Promise<number> {
  const token = process.env.WINGET_GITHUB_TOKEN
  if (!version(tag)) throw new Error(`Not a release tag: ${tag}`)
  if (!token) {
    console.error('WINGET_GITHUB_TOKEN is not set; no Windows channel receipts fetched')
    return 1
  }
  const auth = { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' }
  const listing = await getJson(
    `https://api.github.com/repos/${MIRROR}/actions/artifacts?name=${ARTIFACT_PREFIX}${tag}&per_page=100`,
    auth
  )
  const artifact = pickArtifact(listing, tag)
  if (!artifact) {
    console.error(`no ${ARTIFACT_PREFIX}${tag} artifact on ${MIRROR}`)
    return 1
  }
  // The archive URL redirects to signed storage, which must not receive the GitHub token.
  const redirect = await fetch(artifact.url, { headers: auth, redirect: 'manual' })
  const location = redirect.headers.get('location')
  if (redirect.status !== 302 || !location?.startsWith('https://'))
    throw new Error('No artifact download location')
  const zip = await fetch(location)
  if (!zip.ok) throw new Error(`artifact download returned ${zip.status}`)
  const scratch = mkdtempSync(join(tmpdir(), 'windows-receipts-'))
  writeFileSync(join(scratch, 'receipts.zip'), new Uint8Array(await zip.arrayBuffer()))
  const unzip = spawnSync('python3', [
    '-m',
    'zipfile',
    '-e',
    join(scratch, 'receipts.zip'),
    join(scratch, 'x'),
  ])
  if (unzip.status !== 0) throw new Error('could not unpack the receipts artifact')
  mkdirSync(dir, { recursive: true })
  let kept = 0
  for (const name of readdirSync(join(scratch, 'x'))) {
    const value: unknown = JSON.parse(readFileSync(join(scratch, 'x', name), 'utf8'))
    if (!acceptReceipt(name, value, tag)) continue
    writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n')
    console.log(`${name}: ${(value as { passed?: boolean }).passed ?? 'catalog receipt'}`)
    kept++
  }
  return kept ? 0 : 1
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, first, second] = argv
  const option = (name: string) => {
    const at = argv.indexOf(name)
    return at === -1 ? undefined : argv[at + 1]
  }
  if (command === 'fetch-receipts' && first && second) return fetchReceipts(first, resolve(second))
  if ((command === 'plan' || command === 'run') && first && second) {
    const { rollout } = (await loadPolicies()) as unknown as { rollout: { feed: string } }
    const tag = await resolveTag(rollout.feed, first)
    const requested = option('--previous')
    const prior = requested && version(requested)
    if (argv.includes('--previous') && (!prior || compare(prior, version(tag)!) >= 0))
      throw new Error(`Expected --previous to name a release older than ${tag}`)
    const out = resolve(second)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'tag.txt'), tag)
    const plan = await planTag(tag)
    const files = writePlan(plan, join(out, 'manifests'))
    const older = requested
      ? [requested]
      : previousTags(await getJson(`${rollout.feed}index.json`).catch(() => null), tag)
    let previous: (ReturnType<typeof writePlan> & { tag: string }) | undefined
    // A withdrawn release can still be in the ledger, so take the newest one that plans.
    for (const name of older) {
      try {
        previous = { ...writePlan(await planTag(name), join(out, 'manifests')), tag: name }
        break
      } catch (error) {
        console.error(`cannot upgrade from ${name}: ${(error as Error).message}`)
      }
    }
    if (!previous)
      console.error(
        `No release older than ${tag} can be downloaded, so no WinGet upgrade is checked and this run cannot pass`
      )
    console.log(JSON.stringify({ tag, previous: previous?.tag ?? null, ...files }, null, 2))
    if (command === 'plan') return 0
    if (process.platform !== 'win32') throw new Error('run needs Windows')
    const { observe, rehearseBootstrapUpgrade } = await import('./windows-channel-native.ts')
    const seen = observe(plan, files, previous)
    const receipts = join(out, 'receipts')
    mkdirSync(receipts, { recursive: true })
    const scoop = scoopReceipt(plan, seen)
    const winget = wingetReceipt(plan, seen)
    writeFileSync(join(receipts, 'scoop.json'), JSON.stringify(scoop, null, 2) + '\n')
    writeFileSync(join(receipts, 'winget.json'), JSON.stringify(winget, null, 2) + '\n')
    console.log(JSON.stringify({ scoop, winget, setup: seen.setup }, null, 2))
    // The optional fixture is diagnostic only. Preserve the ordinary receipts and their
    // exit status regardless of download, compilation or observer failures in the fixture.
    if (argv.includes('--fixture-upgrade')) {
      let diagnostic: unknown
      try {
        diagnostic = { status: 'completed', result: await rehearseBootstrapUpgrade(plan, files) }
      } catch (error) {
        diagnostic = {
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        }
      }
      console.log(JSON.stringify({ fixtureUpgrade: diagnostic }, null, 2))
      try {
        const diagnostics = join(out, 'diagnostics')
        mkdirSync(diagnostics, { recursive: true })
        writeFileSync(
          join(diagnostics, 'fixture-upgrade.json'),
          JSON.stringify(diagnostic, null, 2) + '\n'
        )
      } catch (error) {
        console.error(
          `Could not keep the optional fixture diagnostic: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    if (clientVersion(seen.windows) === undefined) {
      const held = smokePassed(seen)
      console.log(
        `${held ? 'Every check held' : 'A check failed'} on ${seen.host}. It is not a Windows client, so these receipts open no channel.`
      )
      return held ? 0 : 1
    }
    return scoop.passed && wingetPassed(winget) && Object.values(seen.setup).every(Boolean) ? 0 : 1
  }
  console.error(
    'Usage: windows-channel-qualification.ts plan|run <tag|daily> <out> [--previous <tag>] [--fixture-upgrade] | fetch-receipts <tag> <dir>'
  )
  return 2
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(String((error as Error).message ?? error))
    return 1
  })
  process.exit(code)
}
