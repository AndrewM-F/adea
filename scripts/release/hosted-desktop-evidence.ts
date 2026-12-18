import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  assertPreviewAuthorization,
  githubReleaseConfig,
  type DesktopReleaseConfig,
  type PreviewAuthorization,
} from '../../apps/desktop/scripts/github-release-config.ts'

import {
  assertReviewedIntelCapsuleVerifier,
  hostedIntelVoiceRoot,
  intelVoicePins,
} from '../../apps/desktop/scripts/hosted-intel-voice-root.ts'

const targets = new Map([
  ['linux-x64', 'linux/x64'],
  ['linux-arm64', 'linux/arm64'],
  ['macos-arm64', 'darwin/arm64'],
  ['macos-x64', 'darwin/x64'],
  ['windows-x64', 'win32/x64'],
])

function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

/** The release a GitHub dispatch names: its tag, source commit and GitLab pipeline. */
export interface DispatchIdentity {
  tag: string
  sourceSha: string
  gitlabPipelineId: string
}

/** How a GitLab read is made; `fetch` in production, a fake in the tests. */
export type GitlabRequest = (
  url: string,
  init: { redirect: 'error'; signal: AbortSignal }
) => Promise<Response>

/** How the retry backoff waits. */
export type Wait = (ms: number) => Promise<void>

/** The admission receipt the GitLab release admission job publishes. */
export interface AdmissionReceipt extends PreviewAuthorization {
  schema?: string
  app?: string
  sourceSha?: string
  tag?: string
  projectId?: number
  pipelineId?: number
  jobId?: number
  qualification?: string
  qualificationPipelineId?: number
  artifactRecipient: string
}

interface GitlabTag {
  name?: string
  protected?: boolean
  commit?: { id?: string }
}

interface GitlabPipeline {
  id?: number
  project_id?: number
  ref?: string
  sha?: string
}

interface GitlabJob {
  id: number
  name?: string
  status?: string
  allow_failure?: boolean
  pipeline?: { id?: number }
  commit?: { id?: string }
  artifacts?: { file_type?: string }[]
}

/** The pins of one Voice helper archive for one platform. */
export type VoicePin = {
  file: string
  sha256: string
  codeSha256: string
  executableSha256?: string
  bytes?: number
}

/** apps/desktop/voice-helpers.lock.json: pins by helper, then by platform. */
export interface VoiceLock {
  helpers: Record<string, Record<string, VoicePin>>
}

/** The parts of a release config the hosted release plan checks. */
export interface ReleasePlanConfig {
  dailyReleaseProfile?: string
  platforms?: Record<string, string[]>
  commandArtifacts?: { cli?: { platforms?: Record<string, string> } }
}

/** One sealed release artifact. */
export interface SealedAsset {
  name: string
  size: number
  sha256: string
}

// Hosted runners have had a GitLab API read stall until the client gave up, after a long
// desktop build, and one bare TimeoutError then failed the whole release. A read that times
// out, loses its connection, or gets 429 or a 5xx is retried with backoff; any other answer is
// final, and the last failure names the request it was for.
const GITLAB_READ_TIMEOUT_MS = 30_000
const GITLAB_READ_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000]
const sleep: Wait = (ms) => new Promise((done) => setTimeout(done, ms))

export async function readGitlab(
  url: string,
  refusal: string,
  request: GitlabRequest = fetch,
  wait: Wait = sleep
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let reason: string
    try {
      const response = await request(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(GITLAB_READ_TIMEOUT_MS),
      })
      if (response.ok) return await response.text()
      requireCondition(response.status === 429 || response.status >= 500, refusal)
      reason = 'answered HTTP ' + response.status
      await response.body?.cancel().catch(() => {})
    } catch (error) {
      const name = (error as { name?: unknown } | null | undefined)?.name
      if (!(error instanceof TypeError) && name !== 'TimeoutError') throw error
      reason = name === 'TimeoutError' ? 'timed out' : 'connection failed'
    }
    if (attempt > GITLAB_READ_BACKOFF_MS.length)
      throw new Error(`${refusal}: GitLab ${reason} after ${attempt} attempts (${url})`)
    await wait(GITLAB_READ_BACKOFF_MS[attempt - 1])
  }
}

export function readDispatch(env: NodeJS.ProcessEnv): DispatchIdentity {
  const tag = env.RELEASE_TAG ?? ''
  const sourceSha = env.SOURCE_SHA ?? ''
  const gitlabPipelineId = env.GITLAB_PIPELINE_ID ?? ''
  requireCondition(
    /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) &&
      tag.length <= 50 &&
      /^[0-9a-f]{40}$/.test(sourceSha) &&
      /^[1-9]\d{0,19}$/.test(gitlabPipelineId),
    'Invalid release dispatch identity'
  )
  requireCondition(
    env.GITHUB_REF === 'refs/tags/' + tag &&
      env.GITHUB_SHA === sourceSha &&
      env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      env.GITHUB_REPOSITORY === 'AndrewM-F/adea',
    'Workflow ref does not match the exact release dispatch'
  )
  return { tag, sourceSha, gitlabPipelineId }
}

export async function verifyGitlabTag(
  identity: DispatchIdentity,
  request: GitlabRequest = fetch,
  wait: Wait = sleep
): Promise<void> {
  const url = 'https://gitlab.com/api/v4/projects/88672280/repository/tags/' + identity.tag
  const tag: GitlabTag = JSON.parse(
    await readGitlab(url, 'Cannot verify the GitLab release ref', request, wait)
  )
  requireCondition(
    tag.name === identity.tag && tag.protected === true && tag.commit?.id === identity.sourceSha,
    'GitLab protected tag does not match source'
  )
}

export async function verifyGitlabAdmission(
  identity: DispatchIdentity,
  request: GitlabRequest = fetch,
  wait: Wait = sleep
): Promise<AdmissionReceipt> {
  const base = 'https://gitlab.com/api/v4/projects/88672280/pipelines/' + identity.gitlabPipelineId
  const get = async (suffix: string): Promise<unknown> =>
    JSON.parse(
      await readGitlab(base + suffix, 'Cannot verify the GitLab admission pipeline', request, wait)
    )
  const pipeline = (await get('')) as GitlabPipeline
  requireCondition(
    String(pipeline.id) === identity.gitlabPipelineId &&
      pipeline.project_id === 88672280 &&
      pipeline.ref === identity.tag &&
      pipeline.sha === identity.sourceSha,
    'GitLab pipeline is not the admitted tag/source'
  )
  const jobs = (await get('/jobs?per_page=100')) as GitlabJob[]
  requireCondition(Array.isArray(jobs) && jobs.length < 100, 'Unbounded GitLab release job listing')
  const matches = jobs.filter(({ name }) => name === 'desktop-github-release-admission')
  const job = matches[0]
  requireCondition(
    matches.length === 1 &&
      job.status === 'success' &&
      job.allow_failure === false &&
      job.pipeline?.id === pipeline.id &&
      job.commit?.id === identity.sourceSha &&
      job.artifacts?.some(({ file_type }) => file_type === 'archive'),
    'Required GitLab release admission did not produce evidence'
  )
  requireCondition(Number.isSafeInteger(job.id) && job.id > 0, 'Invalid GitLab admission job ID')
  const body = await readGitlab(
    'https://gitlab.com/api/v4/projects/88672280/jobs/' +
      job.id +
      '/artifacts/desktop-release-admission.json',
    'Cannot read exact GitLab admission receipt',
    request,
    wait
  )
  requireCondition(body.length <= 16_384, 'Oversized GitLab admission receipt')
  const receipt: AdmissionReceipt = JSON.parse(body)
  requireCondition(
    receipt.schema === 'adea/hosted-desktop-admission/v1' &&
      receipt.app === 'adea' &&
      receipt.sourceSha === identity.sourceSha &&
      receipt.tag === identity.tag &&
      receipt.projectId === 88672280 &&
      receipt.pipelineId === pipeline.id &&
      receipt.jobId === job.id &&
      receipt.qualification === 'passed' &&
      Number.isSafeInteger(receipt.qualificationPipelineId) &&
      (receipt.qualificationPipelineId ?? 0) > 0 &&
      typeof receipt.artifactRecipient === 'string' &&
      /^age1pq1[023456789acdefghjklmnpqrstuvwxyz]{1952}$/.test(receipt.artifactRecipient),
    'GitLab admission receipt did not bind this exact source and encryption recipient'
  )
  assertPreviewAuthorization(receipt)
  return receipt
}

export function expectedAssets(tag: string, platform: string | undefined): string[] {
  if (platform === undefined || !targets.has(platform)) throw new Error('Unknown platform')
  const stem = 'Adea-' + tag + '-' + platform
  const app = platform.startsWith('macos-')
    ? [stem + '.dmg', stem + '.app.tar.zst']
    : platform === 'windows-x64'
      ? [stem + '-Setup.exe', stem + '-Setup.zip', stem + '.tar.zst']
      : [stem + '-Setup.tar.gz', stem + '.tar.zst', stem + '.deb', stem + '.AppImage']
  return [...app, 'adea-cli-' + tag + '-' + platform + '.tar.gz'].toSorted()
}

export function assertReleasePlan(
  config: ReleasePlanConfig,
  voice: VoiceLock,
  version: string,
  tag: string
): void {
  requireCondition(version === tag.slice(1), 'Release tag and desktop manifest version differ')
  const absent = [...targets.keys()].filter(
    (p) => !Array.isArray(config.platforms?.[p]) || !config.commandArtifacts?.cli?.platforms?.[p]
  )
  requireCondition(
    absent.length === 0,
    'Untested or absent release platforms: ' + absent.join(', ')
  )
  requireCondition(
    config.dailyReleaseProfile === 'desktop-v2' &&
      [...targets.keys()].every((platform) => {
        // The absence check above has already refused a platform without both lists.
        const assets = config.platforms?.[platform] ?? []
        const cli = config.commandArtifacts?.cli?.platforms?.[platform] ?? ''
        const [installer, archive] = assets
        const expected = expectedAssets('{tag}', platform)
        return (
          assets.length === 2 &&
          expected.includes(archive) &&
          archive.endsWith('.tar.zst') &&
          expected.includes(installer) &&
          !installer.endsWith('-Setup.zip') &&
          expected.includes(cli) &&
          cli.startsWith('adea-cli-')
        )
      }),
    'Full-platform Daily download policy is missing'
  )
  for (const platform of ['macos-arm64', 'macos-x64']) {
    for (const helper of ['adea-voice-helper', 'adea-transcribe-helper']) {
      const pin = voice.helpers?.[helper]?.[platform]
      requireCondition(
        pin &&
          /^[0-9a-f]{64}$/.test(pin.codeSha256) &&
          /^[0-9a-f]{64}$/.test(pin.sha256) &&
          pin.file.endsWith('-' + platform + '.tar.gz'),
        'Missing pinned ' + helper + ' for ' + platform
      )
    }
  }
}

export async function seal(
  directory: string,
  env: NodeJS.ProcessEnv,
  host: { platform: string; arch: string } = process
): Promise<void> {
  const identity = readDispatch(env)
  const platform = env.DESKTOP_PLATFORM
  requireCondition(
    targets.get(platform ?? '') === host.platform + '/' + host.arch,
    'Build must run natively on its declared platform'
  )
  requireCondition(
    /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID ?? '') &&
      /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ATTEMPT ?? ''),
    'GitHub run identity missing'
  )
  const names = expectedAssets(identity.tag, platform)
  const found = (await readdir(directory)).toSorted()
  requireCondition(found.join('\n') === names.join('\n'), 'Incomplete or unexpected artifact set')
  const assets: SealedAsset[] = []
  for (const name of names) {
    const path = resolve(directory, name)
    const stat = await lstat(path)
    requireCondition(
      stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size < 2 ** 31,
      'Invalid release artifact: ' + name
    )
    const hash = createHash('sha256')
    let size = 0
    for await (const bytes of createReadStream(path)) {
      size += bytes.length
      requireCondition(size <= stat.size, 'Release artifact expanded while being read')
      hash.update(bytes)
    }
    const after = await lstat(path)
    requireCondition(
      size === stat.size &&
        after.size === size &&
        after.ino === stat.ino &&
        after.mtimeMs === stat.mtimeMs &&
        after.ctimeMs === stat.ctimeMs,
      'Release artifact changed while being read'
    )
    assets.push({ name, size, sha256: hash.digest('hex') })
  }
  const receipt = {
    schema: 'adea/hosted-desktop-build/v1',
    app: 'adea',
    ...identity,
    githubRunId: env.GITHUB_RUN_ID,
    githubRunAttempt: env.GITHUB_RUN_ATTEMPT,
    platform,
    releaseAuthorized: false,
    assets,
  }
  await writeFile(resolve(directory, 'desktop-build.json'), JSON.stringify(receipt) + '\n', {
    flag: 'wx',
    mode: 0o600,
  })
}

async function readDesktopManifest(name: string): Promise<unknown> {
  return JSON.parse(await readFile('apps/desktop/' + name, 'utf8'))
}

async function main(args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const identity = readDispatch(env)
  const local = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  requireCondition(
    local.status === 0 && local.stdout.trim() === identity.sourceSha,
    'Checked-out source does not match the GitLab release'
  )
  if (args[0] === 'seal' && args.length === 2) return seal(args[1], env)
  requireCondition(args[0] === 'preflight' && args.length === 1, 'Expected preflight or seal')
  const [config, voice, manifest] = (await Promise.all([
    readDesktopManifest('release-config.json'),
    readDesktopManifest('voice-helpers.lock.json'),
    readDesktopManifest('package.json'),
  ])) as [DesktopReleaseConfig, VoiceLock, { version: string }]
  assertReviewedIntelCapsuleVerifier()
  for (const [helper, expected] of Object.entries(intelVoicePins))
    voice.helpers[helper]['macos-x64'] = expected
  if (env.DESKTOP_PLATFORM === 'macos-x64') {
    const intelRoot = hostedIntelVoiceRoot(env)
    requireCondition(intelRoot, 'Missing exact verified Intel Voice capsule')
    const lock: VoiceLock = JSON.parse(
      await readFile(resolve(intelRoot, 'voice-helpers.lock.json'), 'utf8')
    )
    for (const [helper, expected] of Object.entries(intelVoicePins)) {
      const actual: Record<string, unknown> | undefined = lock.helpers?.[helper]?.['macos-x64']
      requireCondition(
        actual && Object.entries(expected).every(([name, value]) => actual[name] === value),
        'Intel Voice capsule does not match approved executable and archive pins'
      )
    }
  }
  assertReleasePlan(githubReleaseConfig(config), voice, manifest.version, identity.tag)
  await verifyGitlabTag(identity)
  await verifyGitlabAdmission(identity)
}

if (import.meta.main) await main(process.argv.slice(2), process.env)
