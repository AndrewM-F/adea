import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  assertPreviewAuthorization,
  githubReleaseConfig,
} from '../../apps/desktop/scripts/github-release-config.mjs'

import {
  assertReviewedIntelCapsuleVerifier,
  hostedIntelVoiceRoot,
  intelVoicePins,
} from '../../apps/desktop/scripts/hosted-intel-voice-root.mjs'

const targets = new Map([
  ['linux-x64', 'linux/x64'],
  ['linux-arm64', 'linux/arm64'],
  ['macos-arm64', 'darwin/arm64'],
  ['macos-x64', 'darwin/x64'],
  ['windows-x64', 'win32/x64'],
])

function requireCondition(value, message) {
  if (!value) throw new Error(message)
}

// Hosted runners have had a GitLab API read stall until the client gave up, after a long
// desktop build, and one bare TimeoutError then failed the whole release. A read that times
// out, loses its connection, or gets 429 or a 5xx is retried with backoff; any other answer is
// final, and the last failure names the request it was for.
const GITLAB_READ_TIMEOUT_MS = 30_000
const GITLAB_READ_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000]
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export async function readGitlab(url, refusal, request = fetch, wait = sleep) {
  for (let attempt = 1; ; attempt++) {
    let reason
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
      if (!(error instanceof TypeError) && error?.name !== 'TimeoutError') throw error
      reason = error.name === 'TimeoutError' ? 'timed out' : 'connection failed'
    }
    if (attempt > GITLAB_READ_BACKOFF_MS.length)
      throw new Error(`${refusal}: GitLab ${reason} after ${attempt} attempts (${url})`)
    await wait(GITLAB_READ_BACKOFF_MS[attempt - 1])
  }
}

export function readDispatch(env) {
  const { RELEASE_TAG: tag, SOURCE_SHA: sourceSha, GITLAB_PIPELINE_ID: gitlabPipelineId } = env
  requireCondition(
    /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag ?? '') &&
      tag.length <= 50 &&
      /^[0-9a-f]{40}$/.test(sourceSha ?? '') &&
      /^[1-9]\d{0,19}$/.test(gitlabPipelineId ?? ''),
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

export async function verifyGitlabTag(identity, request = fetch, wait = sleep) {
  const url = 'https://gitlab.com/api/v4/projects/88672280/repository/tags/' + identity.tag
  const tag = JSON.parse(
    await readGitlab(url, 'Cannot verify the GitLab release ref', request, wait)
  )
  requireCondition(
    tag.name === identity.tag && tag.protected === true && tag.commit?.id === identity.sourceSha,
    'GitLab protected tag does not match source'
  )
}

export async function verifyGitlabAdmission(identity, request = fetch, wait = sleep) {
  const base = 'https://gitlab.com/api/v4/projects/88672280/pipelines/' + identity.gitlabPipelineId
  const get = async (suffix) =>
    JSON.parse(
      await readGitlab(base + suffix, 'Cannot verify the GitLab admission pipeline', request, wait)
    )
  const pipeline = await get('')
  requireCondition(
    String(pipeline.id) === identity.gitlabPipelineId &&
      pipeline.project_id === 88672280 &&
      pipeline.ref === identity.tag &&
      pipeline.sha === identity.sourceSha,
    'GitLab pipeline is not the admitted tag/source'
  )
  const jobs = await get('/jobs?per_page=100')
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
  const receipt = JSON.parse(body)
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
      receipt.qualificationPipelineId > 0 &&
      typeof receipt.artifactRecipient === 'string' &&
      /^age1pq1[023456789acdefghjklmnpqrstuvwxyz]{1952}$/.test(receipt.artifactRecipient),
    'GitLab admission receipt did not bind this exact source and encryption recipient'
  )
  assertPreviewAuthorization(receipt)
  return receipt
}

export function expectedAssets(tag, platform) {
  requireCondition(targets.has(platform), 'Unknown platform')
  const stem = 'Adea-' + tag + '-' + platform
  const app = platform.startsWith('macos-')
    ? [stem + '.dmg', stem + '.app.tar.zst']
    : platform === 'windows-x64'
      ? [stem + '-Setup.exe', stem + '-Setup.zip', stem + '.tar.zst']
      : [stem + '-Setup.tar.gz', stem + '.tar.zst', stem + '.deb', stem + '.AppImage']
  return [...app, 'adea-cli-' + tag + '-' + platform + '.tar.gz'].toSorted()
}

export function assertReleasePlan(config, voice, version, tag) {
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
        const [installer, archive] = config.platforms[platform]
        const expected = expectedAssets('{tag}', platform)
        return (
          config.platforms[platform].length === 2 &&
          expected.includes(archive) &&
          archive.endsWith('.tar.zst') &&
          expected.includes(installer) &&
          !installer.endsWith('-Setup.zip') &&
          expected.includes(config.commandArtifacts.cli.platforms[platform]) &&
          config.commandArtifacts.cli.platforms[platform].startsWith('adea-cli-')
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

export async function seal(directory, env, host = process) {
  const identity = readDispatch(env)
  const platform = env.DESKTOP_PLATFORM
  requireCondition(
    targets.get(platform) === host.platform + '/' + host.arch,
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
  const assets = []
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

async function readDesktopManifest(name) {
  return JSON.parse(await readFile('apps/desktop/' + name, 'utf8'))
}

async function main(args, env) {
  const identity = readDispatch(env)
  const local = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  requireCondition(
    local.status === 0 && local.stdout.trim() === identity.sourceSha,
    'Checked-out source does not match the GitLab release'
  )
  if (args[0] === 'seal' && args.length === 2) return seal(args[1], env)
  requireCondition(args[0] === 'preflight' && args.length === 1, 'Expected preflight or seal')
  const [config, voice, manifest] = await Promise.all([
    readDesktopManifest('release-config.json'),
    readDesktopManifest('voice-helpers.lock.json'),
    readDesktopManifest('package.json'),
  ])
  assertReviewedIntelCapsuleVerifier()
  for (const [helper, expected] of Object.entries(intelVoicePins))
    voice.helpers[helper]['macos-x64'] = expected
  if (env.DESKTOP_PLATFORM === 'macos-x64') {
    const intelRoot = hostedIntelVoiceRoot(env)
    requireCondition(intelRoot, 'Missing exact verified Intel Voice capsule')
    const lock = JSON.parse(await readFile(resolve(intelRoot, 'voice-helpers.lock.json'), 'utf8'))
    for (const [helper, expected] of Object.entries(intelVoicePins)) {
      const actual = lock.helpers?.[helper]?.['macos-x64']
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
