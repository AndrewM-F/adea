#!/usr/bin/env bun
// Windows package-channel qualification (adea#291). Windows ships unsigned for good (Andrew,
// 2026-12-19), so the only proof Scoop and WinGet need is a native install run of the exact
// published bytes. It runs on the free GitHub-hosted windows-2025 runner
// (.github/workflows/windows-channel-qualification.yml), which is Windows Server 2025: the same
// 24H2 base as Windows 11. Its receipts say so plainly (`host`), and Windows 10, out of support
// since 2025-10-14, is not claimed.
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
const APP_ID = 'dev.adea.desktop'

export type Asset = { name: string; size: number; sha256: string }
type Release = { tag?: string; assets?: Asset[]; [key: string]: unknown }
type File = { path: string; contents: string }
type Plan = {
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

/** The newest ledger release older than tag, for the upgrade run; undefined when none. */
export function previousTag(ledger: unknown, tag: string): string | undefined {
  const current = version(tag)
  const rows = (ledger as { releases?: unknown } | null)?.releases
  if (!current || !Array.isArray(rows)) return undefined
  const older = rows
    .map((row) => (row as { tag?: unknown }).tag)
    .filter((t): t is string => typeof t === 'string' && !!version(t))
    .filter((t) => compare(version(t)!, current) < 0)
    .toSorted((a, b) => compare(version(b)!, version(a)!))
  return older[0]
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
  windowsBuild: number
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
}

/** The Scoop receipt `stage --receipts` reads: passing only when every Scoop check held. */
export function scoopReceipt(plan: Pick<Plan, 'tag' | 'scoop'>, seen: Observed) {
  const { installed, shim, managerMarker, uninstalled } = seen.scoop
  return {
    schema: 'adea/scoop-qualification/v1',
    tag: plan.tag,
    passed: installed && shim && managerMarker && uninstalled,
    asset: plan.scoop,
    host: seen.host,
    checks: seen.scoop,
  }
}

/**
 * The stable-catalog.v1 receipt for the standalone Setup.exe. Windows 11 is claimed from the
 * hosted Server 2025 run (build 22000 or later), stated in `host`; Windows 10 is not claimed.
 * Without a previous release there is no upgrade run, so upgrade and profileRetained are false.
 */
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
    freshInstall: w.freshInstall,
    launch: w.launch,
    upgrade: w.upgrade === true,
    profileRetained: w.profileRetained === true,
    managerOwnsUpdates: w.managerOwnsUpdates,
    windows11: seen.windowsBuild >= 22000,
    unattended: w.unattended,
    uninstall: w.uninstall,
    authenticode: w.authenticode,
  }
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
  const doc = value as { tag?: unknown; schema?: unknown; channel?: unknown } | null
  if (!doc || doc.tag !== tag) return false
  if (name === 'scoop.json') return doc.schema === 'adea/scoop-qualification/v1'
  if (name === 'winget.json') return doc.schema === 'stable-catalog.v1' && doc.channel === 'winget'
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

function writePlan(plan: Plan, dir: string) {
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

/** Runs a PowerShell script; its exit code and output, with a hard time limit. */
function ps(script: string, timeoutMs = 15 * 60_000) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: timeoutMs }
  )
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  console.log(`> ${script.split('\n')[0]}\n${out.trim()}`)
  return { ok: result.status === 0 && !result.error, out: (result.stdout ?? '').trim() }
}

const quote = (path: string) => `'${path.replaceAll("'", "''")}'`
const appRoot = `$env:LOCALAPPDATA\\${APP_ID}\\stable`
const scoopPath = `$env:PATH = "$env:USERPROFILE\\scoop\\shims;$env:PATH";`
const wingetFlags =
  '--silent --accept-package-agreements --accept-source-agreements --disable-interactivity'

function installedVersion(): string {
  return ps(
    `$keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
     Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Adea*' } | Select-Object -First 1 -ExpandProperty DisplayVersion`
  ).out
}

function wingetInstall(manifestDir: string): boolean {
  return ps(`winget install --manifest ${quote(manifestDir)} ${wingetFlags}`).ok
}

function wingetUninstall(): boolean {
  const removed = ps(`winget uninstall --name Adea --exact ${wingetFlags}`).ok
  return (
    removed && installedVersion() === '' && !ps(`Test-Path "${appRoot}\\app"`).out.includes('True')
  )
}

function launch(): boolean {
  return ps(
    `$exe = Get-ChildItem -Path "${appRoot}\\app" -Recurse -Filter launcher.exe -ErrorAction SilentlyContinue | Select-Object -First 1
     if (-not $exe) { exit 1 }
     $p = Start-Process -FilePath $exe.FullName -PassThru
     Start-Sleep -Seconds 30
     $alive = -not $p.HasExited
     Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}") } | Stop-Process -Force -ErrorAction SilentlyContinue
     if ($alive) { exit 0 } else { exit 1 }`
  ).ok
}

/** Windows only: the native Scoop and WinGet runs. */
function observe(
  plan: Plan,
  files: ReturnType<typeof writePlan>,
  previous?: ReturnType<typeof writePlan>
): Observed {
  const host = ps(
    `$os = Get-CimInstance Win32_OperatingSystem; "GitHub-hosted windows-2025 runner: $($os.Caption) build $($os.BuildNumber) (Windows Server, the Windows 11 24H2 base)"`
  ).out
  const windowsBuild = Number(ps('[Environment]::OSVersion.Version.Build').out) || 0

  ps(
    `if (-not (Get-Command scoop -ErrorAction SilentlyContinue)) { iex "& {$(irm get.scoop.sh)} -RunAsAdmin" }; ${scoopPath} scoop install 7zip zstd`
  )
  const installed = ps(`${scoopPath} scoop install ${quote(files.scoopManifest)}`).ok
  const shim = ps(
    `${scoopPath} if (Get-Command adea -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }`
  ).ok
  const managerMarker = ps(
    `${scoopPath} $dir = scoop prefix adea; if ((Get-Content -Raw (Join-Path $dir '.package-manager')) -eq 'scoop') { exit 0 } else { exit 1 }`
  ).ok
  const uninstalled =
    ps(`${scoopPath} scoop uninstall adea`).ok &&
    !ps(
      `${scoopPath} if (Test-Path "$env:USERPROFILE\\scoop\\apps\\adea") { 'present' }`
    ).out.includes('present')

  ps(
    'winget --version; if ($LASTEXITCODE -ne 0) { Install-PackageProvider NuGet -Force | Out-Null; Install-Module Microsoft.WinGet.Client -Force -Scope AllUsers; Repair-WinGetPackageManager -AllUsers -Latest }'
  )
  ps('winget settings --enable LocalManifestFiles')
  const want = plan.tag.slice(1)
  const fresh = wingetInstall(files.wingetDir)
  const freshInstall = fresh && installedVersion() === want
  const managerOwnsUpdates = ps(
    `if ((Get-Content -Raw "${appRoot}\\app\\.package-manager" -ErrorAction SilentlyContinue).Trim() -eq 'winget') { exit 0 } else { exit 1 }`
  ).ok
  const launched = freshInstall && launch()
  const uninstall = wingetUninstall()
  let upgrade: boolean | null = null
  let profileRetained: boolean | null = null
  let upgradeUnattended = true
  if (previous) {
    const before = wingetInstall(previous.wingetDir)
    ps(
      `New-Item -ItemType Directory -Force "${appRoot}" | Out-Null; Set-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Value '${plan.tag}'`
    )
    const after = wingetInstall(files.wingetDir)
    upgradeUnattended = before && after
    upgrade = before && after && installedVersion() === want
    profileRetained = ps(
      `if ((Get-Content -Raw "${appRoot}\\qualification-sentinel" -ErrorAction SilentlyContinue).Trim() -eq '${plan.tag}') { exit 0 } else { exit 1 }`
    ).ok
    wingetUninstall()
  }
  const authenticode = ps(
    `$f = Join-Path $env:TEMP ${quote(plan.winget.name)}; Invoke-WebRequest -UseBasicParsing -Uri ${quote(`https://adea.dev/releases/adea/${plan.tag}/${plan.winget.name}`)} -OutFile $f; (Get-AuthenticodeSignature $f).Status`
  ).out.endsWith('Valid')
  return {
    host,
    windowsBuild,
    scoop: { installed, shim, managerMarker, uninstalled },
    winget: {
      freshInstall,
      launch: launched,
      upgrade,
      profileRetained,
      managerOwnsUpdates,
      unattended: fresh && upgradeUnattended,
      uninstall,
      authenticode,
    },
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
    const out = resolve(second)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'tag.txt'), tag)
    const plan = await planTag(tag)
    const files = writePlan(plan, join(out, 'manifests'))
    const previousName =
      option('--previous') ??
      previousTag(await getJson(`${rollout.feed}index.json`).catch(() => null), tag)
    let previous: ReturnType<typeof writePlan> | undefined
    if (previousName) {
      try {
        previous = writePlan(await planTag(previousName), join(out, 'manifests'))
      } catch (error) {
        console.error(`no upgrade run: ${previousName} does not plan (${(error as Error).message})`)
      }
    }
    console.log(JSON.stringify({ tag, previous: previousName ?? null, ...files }, null, 2))
    if (command === 'plan') return 0
    if (process.platform !== 'win32') throw new Error('run needs Windows')
    const seen = observe(plan, files, previous)
    const receipts = join(out, 'receipts')
    mkdirSync(receipts, { recursive: true })
    const scoop = scoopReceipt(plan, seen)
    const winget = wingetReceipt(plan, seen)
    writeFileSync(join(receipts, 'scoop.json'), JSON.stringify(scoop, null, 2) + '\n')
    writeFileSync(join(receipts, 'winget.json'), JSON.stringify(winget, null, 2) + '\n')
    console.log(JSON.stringify({ scoop, winget }, null, 2))
    const wingetPassed = Object.entries(winget).every(
      ([key, value]) => typeof value !== 'boolean' || key === 'authenticode' || value
    )
    return scoop.passed && wingetPassed ? 0 : 1
  }
  console.error(
    'Usage: windows-channel-qualification.ts plan|run <tag|daily> <out> [--previous <tag>] | fetch-receipts <tag> <dir>'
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
