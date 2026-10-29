import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  calendarVersion,
  devTag,
  requiredPlatforms,
  requiredAssets,
  qualificationAssetName,
  buildQualification,
  validateQualification,
  validateQualificationRun,
  promotionPlan,
  compareReleaseOrder,
} from './release-policy.mjs'

const repository = process.env.GITHUB_REPOSITORY ?? 'adea-ai/adea'
const root = `repos/${repository}`
export function githubApi(endpoint, method = 'GET', body) {
  try {
    return JSON.parse(
      execFileSync('gh', ['api', endpoint, '--method', method, ...(body ? ['--input', '-'] : [])], {
        input: body ? JSON.stringify(body) : undefined,
        encoding: 'utf8',
        // Bound each API response (including stderr) to 64 MiB; oversized pages fail closed.
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    )
  } catch (error) {
    if (method === 'GET' && /HTTP 404/.test(String(error.stderr))) return null
    throw error
  }
}
export function allReleases(api = githubApi) {
  const releases = []
  for (let page = 1; ; page++) {
    const batch = api(`${root}/releases?per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error('Cannot enumerate releases')
    releases.push(...batch)
    if (batch.length < 100) return releases
  }
}
export async function ensureRelease(
  { kind, sha, date, count },
  api = githubApi,
  qualify = qualificationFor
) {
  if (!['dev', 'daily'].includes(kind)) throw new Error('Invalid release kind')
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid source SHA')
  const tag = kind === 'dev' ? devTag(date, count) : `v${calendarVersion(date)}`
  let release = api(`${root}/releases/tags/${tag}`)
  if (!release)
    release = api(`${root}/releases`, 'POST', {
      tag_name: tag,
      target_commitish: sha,
      name: `Adea ${tag}`,
      prerelease: true,
      make_latest: 'false',
      body: `adea-channel:${kind}\n\nSource: ${sha}\n\n${kind === 'dev' ? 'macOS ARM64 dev build.' : 'Daily: macOS ARM64, Windows x64, Linux x64. Qualification remains pending until a successful immutable per-attempt receipt is verified.'}`,
    })
  if (!release?.body?.includes(`adea-channel:${kind}`))
    throw new Error('Release identity collision')
  const sourceSha = api(`${root}/commits/${tag}`)?.sha
  if (
    !sourceSha ||
    !release.body.includes(`Source: ${sourceSha}`) ||
    (kind === 'dev' && sourceSha !== sha)
  )
    throw new Error('Immutable dev tag target mismatch')
  // A daily rerun reuses the first source selected that UTC day, even if main moved.
  let complete = false
  try {
    await qualify(release, api)
    complete = true
  } catch {
    /* Missing/stale/failed proof must dispatch repair, even if every payload filename exists. */
  }
  const producer = release.body.match(
    /<!-- adea-payload-run:v1 ([1-9]\d*) (v\S+) ([a-f0-9]{40}) -->/
  )
  let repairRunId,
    pending = false
  if (!complete && producer) {
    if (producer[2] !== tag || producer[3] !== sourceSha)
      throw new Error('Producer marker identity mismatch')
    const run = api(`${root}/actions/runs/${producer[1]}`)
    if (
      String(run?.id) !== producer[1] ||
      run.repository?.full_name !== repository ||
      run.path !== '.github/workflows/release-assets.yml' ||
      !['workflow_dispatch', 'release'].includes(run.event)
    )
      throw new Error('Untrusted producer run')
    const ancestry = api(`${root}/compare/${run.head_sha}...main`)
    if (!['ahead', 'identical'].includes(ancestry?.status))
      throw new Error('Producer workflow is not on main')
    pending = run.status !== 'completed'
    if (!pending) repairRunId = producer[1]
  }
  return { tag, sourceSha, complete, pending, repairRunId }
}
function artifactIdentity(name, bytes) {
  return {
    name,
    size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  }
}
function sameBytes(asset, bytes) {
  return asset.size === bytes.size && asset.digest === bytes.digest
}
function uploadReleaseAsset(tag, path) {
  execFileSync('gh', ['release', 'upload', tag, path, '--repo', repository], { stdio: 'inherit' })
}
export function uploadOnce(
  tag,
  paths,
  api = githubApi,
  upload = uploadReleaseAsset,
  beforeUpload = () => {}
) {
  for (const path of paths) {
    const release = api(`${root}/releases/tags/${tag}`)
    if (!release) throw new Error('Release missing')
    const local = artifactIdentity(basename(path), readFileSync(path))
    const existing = release.assets.filter((asset) => asset.name === local.name)
    if (existing.length) {
      if (existing.length !== 1 || !sameBytes(existing[0], local))
        throw new Error(`Immutable asset conflict: ${local.name}`)
      continue
    }
    beforeUpload()
    upload(tag, path)
  }
}
export function assertPublishIdentity(identity, api = githubApi) {
  if (api(`${root}/commits/${identity.tag}`)?.sha !== identity.sourceSha)
    throw new Error('Release tag moved from the planned source')
  for (const sha of [identity.sourceSha, identity.workflowSha]) {
    if (!['ahead', 'identical'].includes(api(`${root}/compare/${sha}...main`)?.status))
      throw new Error('Publication source or workflow is not on main')
  }
}
export function publishBundle(directory, identity, api = githubApi, upload = uploadReleaseAsset) {
  const release = api(`${root}/releases/tags/${identity.tag}`)
  if (!release || !release.body?.includes(`Source: ${identity.sourceSha}`))
    throw new Error('Release source mismatch')
  const local = requiredAssets(identity.tag).map((name) =>
    artifactIdentity(name, readFileSync(join(directory, name)))
  )
  const natives = requiredPlatforms(identity.tag).map((platform) =>
    JSON.parse(readFileSync(join(directory, `installer-test-${platform}.json`), 'utf8'))
  )
  // No public writes until the exact current-attempt native receipts attest all local payload bytes.
  buildQualification({ ...release, assets: local }, identity, natives)
  assertPublishIdentity(identity, api)
  const pointer = `<!-- adea-payload-run:v1 ${identity.runId} ${identity.tag} ${identity.sourceSha} -->`
  if (!release.body.includes(pointer))
    api(`${root}/releases/${release.id}`, 'PATCH', {
      body: release.body.replace(/\n?<!-- adea-payload-run:v1 [^>]+ -->/g, '') + '\n\n' + pointer,
    })
  const names = requiredAssets(identity.tag)
  uploadOnce(
    identity.tag,
    names.filter((name) => name !== 'latest.json').map((name) => join(directory, name)),
    api,
    upload,
    () => assertPublishIdentity(identity, api)
  )
  assertPublishIdentity(identity, api)
  const current = api(`${root}/releases/tags/${identity.tag}`)
  const manifest = local.find((asset) => asset.name === 'latest.json')
  const existingManifest = current.assets.filter((asset) => asset.name === 'latest.json')
  if (
    existingManifest.length &&
    (existingManifest.length !== 1 || !sameBytes(existingManifest[0], manifest))
  )
    throw new Error('Immutable asset conflict: latest.json')
  const receipt = buildQualification(
    {
      ...current,
      assets: [...current.assets.filter((asset) => asset.name !== 'latest.json'), manifest],
    },
    identity,
    natives
  )
  const path = join(directory, qualificationAssetName(receipt))
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n')
  uploadOnce(identity.tag, [path], api, upload, () => assertPublishIdentity(identity, api))
  // The discoverable signed manifest is the final public write.
  assertPublishIdentity(identity, api)
  uploadOnce(identity.tag, [join(directory, 'latest.json')], api, upload, () =>
    assertPublishIdentity(identity, api)
  )
  return receipt
}
function downloadQualification(tag, name) {
  return execFileSync('gh', [
    'release',
    'download',
    tag,
    '--repo',
    repository,
    '--pattern',
    name,
    '--output',
    '-',
  ])
}
export async function qualificationFor(release, api = githubApi, download = downloadQualification) {
  const sourceSha = api(`${root}/commits/${release.tag_name}`)?.sha
  const pattern = /^qualification-([1-9]\d*)-([1-9]\d*)\.json$/
  const candidates = (release.assets ?? [])
    .filter((asset) => pattern.test(asset.name))
    .toSorted((a, b) => {
      const first = a.name.match(pattern),
        second = b.name.match(pattern)
      return Number(second[1]) - Number(first[1]) || Number(second[2]) - Number(first[2])
    })
  for (const asset of candidates) {
    try {
      if (release.assets.filter((item) => item.name === asset.name).length !== 1)
        throw new Error('Ambiguous qualification asset')
      const bytes = Buffer.from(download(release.tag_name, asset.name))
      if (!sameBytes(asset, artifactIdentity(asset.name, bytes)))
        throw new Error('Qualification asset bytes changed')
      const receipt = JSON.parse(bytes.toString('utf8'))
      if (asset.name !== qualificationAssetName(receipt))
        throw new Error('Qualification filename identity mismatch')
      validateQualification(release, receipt, sourceSha)
      // Read the immutable attempt, not the run's mutable latest-attempt summary.
      const attemptRoot = `${root}/actions/runs/${receipt.runId}/attempts/${receipt.runAttempt}`
      const run = api(attemptRoot)
      const jobs = []
      for (let page = 1; ; page++) {
        const response = api(`${attemptRoot}/jobs?per_page=100&page=${page}`)
        if (!Array.isArray(response?.jobs)) throw new Error('Cannot inspect qualification jobs')
        jobs.push(...response.jobs)
        if (response.jobs.length < 100) break
      }
      validateQualificationRun(run, jobs, receipt, repository)
      for (const commit of [sourceSha, receipt.workflowSha]) {
        const comparison = api(`${root}/compare/${commit}...main`)
        if (!['ahead', 'identical'].includes(comparison?.status))
          throw new Error('Qualification/source is not on main')
      }
      return receipt
    } catch {
      /* A failed/interrupted attempt is retained; a later immutable attempt may qualify. */
    }
  }
  throw new Error('No successful immutable qualification matches the current payloads')
}
export async function promote({ now, held, qualify = qualificationFor, api = githubApi }) {
  if (held) return { status: 'held' }
  const plan = promotionPlan(allReleases(api), now)
  if (!plan) return { status: 'soaking' }
  let selected
  // Prefer the newest qualified daily, never substitute a dev or mac-only release.
  for (const candidate of [...plan.candidates, plan.candidate].filter(
    (r, i, a) => a.findIndex((x) => x.id === r.id) === i
  )) {
    try {
      await qualify(candidate, api)
      selected = candidate
      break
    } catch (error) {
      console.error(`Holding ${candidate.tag_name}: ${error.message}`)
    }
  }
  if (!selected) return { status: 'unqualified' }
  const marker = `<!-- adea-stable:v1 ${selected.tag_name} -->`
  const body = selected.body.includes(marker)
    ? selected.body
    : `${selected.body}\n\n${marker}\n<!-- adea-stable-time:${now} -->`
  api(`${root}/releases/${selected.id}`, 'PATCH', { prerelease: false, make_latest: 'true', body })
  const older = allReleases(api).filter(
    (r) => r.draft === false && compareReleaseOrder(r, selected) < 0
  )
  for (const release of older) {
    if (release.prerelease)
      api(`${root}/releases/${release.id}`, 'PATCH', { prerelease: false, make_latest: 'false' })
  }
  // Cleanup never gets to choose Latest, including on a resumed partial run.
  api(`${root}/releases/${selected.id}`, 'PATCH', { prerelease: false, make_latest: 'true' })
  return { status: 'stable', tag: selected.tag_name, older: older.length }
}

export async function runReleaseCommand({
  env = process.env,
  argv = process.argv,
  exec = execFileSync,
  api = githubApi,
  qualify = qualificationFor,
  upload = uploadReleaseAsset,
} = {}) {
  if (env.GITHUB_ACTIONS !== 'true') throw new Error('Release mutations run only in GitHub Actions')
  const command = argv[2]
  if (command === 'cut') {
    const kind = argv[3]
    if (!['daily', 'dev'].includes(kind)) throw new Error('Expected daily or dev')
    const sha = env.SOURCE_SHA
    const count = Number(
      exec('git', ['rev-list', '--first-parent', '--count', sha], {
        encoding: 'utf8',
      }).trim()
    )
    const date =
      kind === 'daily'
        ? api(`${root}/actions/runs/${env.GITHUB_RUN_ID}`).created_at
        : exec('git', ['show', '-s', '--format=%cI', sha], { encoding: 'utf8' }).trim()
    const result = await ensureRelease({ kind, sha, date, count }, api, qualify)
    console.log(JSON.stringify(result))
    if (!result.complete && result.repairRunId)
      exec('gh', ['run', 'rerun', result.repairRunId, '--repo', repository], {
        stdio: 'inherit',
      })
    else if (!result.complete && !result.pending)
      exec(
        'gh',
        [
          'workflow',
          'run',
          'release-assets.yml',
          '--repo',
          repository,
          '--ref',
          'main',
          '-f',
          `tag=${result.tag}`,
        ],
        { stdio: 'inherit' }
      )
  } else if (command === 'publish') {
    publishBundle(
      argv[3],
      {
        tag: env.RELEASE_TAG,
        sourceSha: env.SOURCE_SHA,
        workflowSha: env.WORKFLOW_SHA,
        runId: env.GITHUB_RUN_ID,
        runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
      },
      api,
      upload
    )
  } else if (command === 'upload') {
    uploadOnce(env.RELEASE_TAG, argv.slice(3), api, upload)
  } else if (command === 'qualify') {
    const tag = env.RELEASE_TAG
    const release = api(`${root}/releases/tags/${tag}`)
    const identity = {
      tag,
      sourceSha: env.SOURCE_SHA,
      workflowSha: env.WORKFLOW_SHA,
      runId: env.GITHUB_RUN_ID,
      runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    }
    const installerReceipts = requiredPlatforms(tag).map((platform) =>
      JSON.parse(readFileSync(join(argv[3], `installer-test-${platform}.json`), 'utf8'))
    )
    const receipt = buildQualification(release, identity, installerReceipts)
    const path = join(argv[3], qualificationAssetName(receipt))
    writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n')
    uploadOnce(tag, [path], api, upload)
  } else if (command === 'promote') {
    console.log(
      JSON.stringify(
        await promote({
          now: new Date().toISOString(),
          held: env.STABLE_PROMOTION_HELD === 'true',
          api,
          qualify,
        })
      )
    )
  } else throw new Error('Expected cut, upload, qualify or promote')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await runReleaseCommand()
