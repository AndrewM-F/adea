// Public readback must match the protected intake before it can become a handoff.
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { hostSync } from '../tooling/host-effect.ts'
import { scopedHostReader, scopedHostResponse } from '../tooling/host-http.ts'
import type { PreviewContext, PreviewAsset } from './github-unsigned-preview-publish.ts'

type Json = Record<string, unknown>
const stages = [
  'github-run',
  'github-tag',
  'github-release',
  'daily-channel',
  'daily-version',
  'gitlab-tag',
  'release-pipeline',
  'admission-artifact',
  'release-jobs',
  'release-job',
  'suite-project',
  'suite-branch',
  'coordinator-pipeline',
  'coordinator-jobs',
  'unspecified',
] as const
export type EvidenceStage = (typeof stages)[number]
type Read = (path: string, stage: EvidenceStage) => Promise<unknown>
const id = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const object = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const adeaProject = 88672280
const coordinatorProject = 88944716

/**
 * Credentials for one GitLab evidence read. The admission token belongs to Adea's own project; the
 * fleet coordinator is read with its separate read-only token, as the release job does.
 */
export function gitlabEvidenceHeaders(
  path: string,
  env: Record<string, string | undefined>
): Record<string, string> {
  const root = `/projects/${coordinatorProject}`
  const coordinator = path === root || path.startsWith(`${root}/`)
  const token =
    (coordinator && env.GITLAB_EVIDENCE_TOKEN) || env.DESKTOP_GITLAB_ADMISSION_READ_TOKEN
  if (token) return { 'PRIVATE-TOKEN': token }
  requireValue(env.CI_JOB_TOKEN, 'Missing GitLab evidence credentials')
  return { 'JOB-TOKEN': env.CI_JOB_TOKEN }
}

const maximumEvidenceBytes = 1_000_000

/** Read bounded evidence and release its response even if the headers or body are refused. */
export function readPublicationEvidenceEffect(
  url: string,
  headers: Record<string, string>,
  dispatch: (url: string, options: RequestInit) => Promise<Response> = fetch,
  stage: EvidenceStage = 'unspecified'
) {
  const label = stages.includes(stage) ? stage : 'unspecified'
  return Effect.scoped(
    Effect.gen(function* () {
      const { response, abort } = yield* scopedHostResponse((signal) =>
        dispatch(url, {
          headers,
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        })
      ).pipe(Effect.mapError(() => 'transport' as const))
      if (!response.ok)
        return yield* Effect.fail(
          response.status >= 500 ? 'http-5xx' : response.status >= 400 ? 'http-4xx' : 'http-other'
        )
      if (!response.body) return yield* Effect.fail('missing-body')
      if (
        response.headers.get('x-next-page') ||
        /rel="next"/i.test(response.headers.get('link') ?? '')
      ) {
        return yield* Effect.fail('pagination')
      }
      const reader = yield* scopedHostReader(response.body, abort).pipe(
        Effect.mapError(() => 'body-reader' as const)
      )
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const part = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: () => 'body-read' as const,
        })
        if (part.done) break
        size += part.value.byteLength
        if (size > maximumEvidenceBytes) return yield* Effect.fail('oversized')
        chunks.push(part.value)
      }
      return yield* hostSync(
        () => JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size))) as unknown
      ).pipe(Effect.mapError(() => 'invalid-json' as const))
    })
  ).pipe(
    Effect.mapError(
      (category) => new Error(`Publication evidence readback failed (${label}, ${category})`)
    )
  )
}

/** Build the exact cross-project receipt from independently read public evidence. */
export async function publicationReceipt({
  context,
  admissionJob,
  coordinator,
  coordinatorJob,
  publisherJob,
  publishedAssets,
  github,
  daily,
}: {
  context: PreviewContext
  admissionJob: number
  coordinator: number
  coordinatorJob: number
  publisherJob: number
  publishedAssets: readonly PreviewAsset[]
  github: Read
  daily: Read
}): Promise<Json> {
  requireValue(
    [admissionJob, coordinator, coordinatorJob, publisherJob].every(id),
    'Invalid publication identity'
  )
  const { tag, source, intake } = context
  const required = [...context.installers]
    .filter((name) => !name.endsWith('-Setup.tar.gz'))
    .toSorted()
  const expected: Record<string, { sha256: string; size: number }> = {}
  for (const name of required) {
    const asset = intake.assets.find((row) => row.name === name)
    requireValue(asset, 'Missing protected installer')
    expected[name] = { sha256: asset.sha256, size: asset.size }
  }
  const prepared = new Map(publishedAssets.map((asset) => [asset.name, asset]))
  requireValue(
    prepared.size === publishedAssets.length && prepared.size > 0 && prepared.size < 100,
    'Prepared publication inventory refused'
  )
  for (const input of intake.assets) {
    const asset = prepared.get(input.name)
    requireValue(
      asset && asset.size === input.size && asset.sha256 === input.sha256,
      'Prepared publication differs from protected intake'
    )
  }
  const root = '/repos/AndrewM-F/adea'
  const run = await github(`${root}/actions/runs/${intake.githubRunId}`, 'github-run')
  requireValue(
    object(run) &&
      run.id === intake.githubRunId &&
      run.head_sha === source &&
      (intake.githubRunAttempt === 1 || intake.githubRunAttempt === 2) &&
      run.run_attempt === intake.githubRunAttempt &&
      run.event === 'workflow_dispatch' &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      run.path === '.github/workflows/desktop-release.yml',
    'Hosted build readback refused'
  )
  const commit = await github(`${root}/commits/${tag}`, 'github-tag')
  requireValue(object(commit) && commit.sha === source, 'Public tag readback refused')
  const release = await github(`${root}/releases/tags/${tag}`, 'github-release')
  requireValue(
    object(release) &&
      id(release.id) &&
      release.tag_name === tag &&
      release.draft === false &&
      typeof release.published_at === 'string' &&
      Number.isFinite(Date.parse(release.published_at)) &&
      Array.isArray(release.assets) &&
      release.assets.length <= 100,
    'Public release readback refused'
  )
  const assets = new Map<string, Json>()
  for (const row of release.assets) {
    requireValue(
      object(row) && typeof row.name === 'string' && !assets.has(row.name),
      'Ambiguous public assets'
    )
    assets.set(row.name, row)
  }
  requireValue(
    assets.size === prepared.size,
    'Public release inventory differs from prepared publication'
  )
  for (const input of prepared.values()) {
    const row = assets.get(input.name)
    requireValue(
      row &&
        row.state === 'uploaded' &&
        row.size === input.size &&
        row.digest === `sha256:${input.sha256}` &&
        row.browser_download_url ===
          `https://github.com/AndrewM-F/adea/releases/download/${tag}/${input.name}`,
      'Public asset differs from protected intake'
    )
  }
  const canonical = (document: unknown): { bytes: string; publishedAt: string } => {
    requireValue(
      object(document) &&
        document.tag === tag &&
        document.channel === 'daily' &&
        typeof document.publishedAt === 'string' &&
        Number.isFinite(Date.parse(document.publishedAt)) &&
        (document.missingPlatforms === undefined ||
          (Array.isArray(document.missingPlatforms) && document.missingPlatforms.length === 0)) &&
        Object.keys(document).every((key) =>
          ['tag', 'channel', 'publishedAt', 'assets', 'missingPlatforms'].includes(key)
        ) &&
        Array.isArray(document.assets) &&
        document.assets.length > 0 &&
        document.assets.length <= 200,
      'Daily readback refused'
    )
    const rows: Record<string, { sha256: string; size: number }> = {}
    for (const value of document.assets) {
      requireValue(
        object(value) &&
          Object.keys(value).toSorted().join(',') === 'name,sha256,size' &&
          typeof value.name === 'string' &&
          /^[A-Za-z0-9][A-Za-z0-9._@+~-]{0,199}$/.test(value.name) &&
          id(value.size) &&
          value.size <= 2_000_000_000 &&
          typeof value.sha256 === 'string' &&
          /^[0-9a-f]{64}$/.test(value.sha256) &&
          !Object.hasOwn(rows, value.name),
        'Invalid Daily asset'
      )
      rows[value.name] = { sha256: value.sha256, size: value.size }
    }
    requireValue(
      Object.keys(rows).length === prepared.size,
      'Daily inventory differs from prepared publication'
    )
    for (const asset of prepared.values()) {
      requireValue(
        rows[asset.name]?.size === asset.size && rows[asset.name]?.sha256 === asset.sha256,
        'Daily differs from protected intake'
      )
    }
    const sorted = Object.fromEntries(
      Object.entries(rows).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    )
    return {
      bytes: JSON.stringify({
        assets: sorted,
        channel: 'daily',
        publishedAt: document.publishedAt,
        tag,
      }),
      publishedAt: document.publishedAt,
    }
  }
  const current = canonical(await daily('/adea/channels/daily.json', 'daily-channel'))
  const versioned = canonical(await daily(`/adea/${tag}/release.json`, 'daily-version'))
  requireValue(
    current.bytes === versioned.bytes &&
      Date.parse(current.publishedAt) === Date.parse(release.published_at),
    'Daily readback differs from the published release'
  )
  return {
    schema: 'adea/production-chain-publication/v1',
    app: 'adea',
    sourceSha: source,
    tag,
    gitlabPipelineId: Number(context.pipeline),
    gitlabJobId: publisherJob,
    gitlabAdmissionJobId: admissionJob,
    coordinatorPipelineId: coordinator,
    logicalRunId: `fleet-${coordinator}`,
    githubRunId: intake.githubRunId,
    githubRunAttempt: intake.githubRunAttempt,
    installers: expected,
    coordinatorJobId: coordinatorJob,
    githubReleaseId: release.id,
    dailyInventorySha256: createHash('sha256').update(current.bytes).digest('hex'),
    publishedAt: current.publishedAt,
  }
}

/** Verify current, unsuperseded protected publisher and its original coordinator. */
export async function publicationIdentity({
  context,
  admission,
  publisherJob,
  get,
}: {
  context: PreviewContext
  admission: Record<string, unknown>
  publisherJob: number
  get: Read
}): Promise<{ admissionJob: number; coordinator: number; coordinatorJob: number }> {
  const admissionJob = admission.jobId
  const coordinator = admission.qualificationPipelineId
  requireValue(
    id(admissionJob) && id(coordinator) && id(publisherJob),
    'Invalid protected publication identity'
  )
  const project = adeaProject
  const suite = coordinatorProject
  const pipeline = Number(context.pipeline)
  const root = `/projects/${project}`
  const coordinatorRoot = `/projects/${suite}`
  const tag = await get(`${root}/repository/tags/${context.tag}`, 'gitlab-tag')
  requireValue(
    object(tag) &&
      tag.name === context.tag &&
      tag.protected === true &&
      object(tag.commit) &&
      tag.commit.id === context.source,
    'Protected tag refused'
  )
  const releasePipeline = await get(`${root}/pipelines/${pipeline}`, 'release-pipeline')
  requireValue(
    object(releasePipeline) &&
      releasePipeline.id === pipeline &&
      releasePipeline.project_id === project &&
      releasePipeline.ref === context.tag &&
      releasePipeline.tag === true &&
      releasePipeline.sha === context.source,
    'Protected release pipeline refused'
  )
  const original = await get(
    `${root}/jobs/${admissionJob}/artifacts/desktop-release-admission.json`,
    'admission-artifact'
  )
  const stable = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
    if (object(value))
      return `{${Object.keys(value)
        .toSorted()
        .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
        .join(',')}}`
    return JSON.stringify(value) ?? 'undefined'
  }
  requireValue(
    object(original) && stable(original) === stable(admission),
    'Protected admission input changed'
  )
  const jobs = await get(`${root}/pipelines/${pipeline}/jobs?per_page=100`, 'release-jobs')
  requireValue(Array.isArray(jobs) && jobs.length < 100, 'Release job inventory refused')
  for (const [name, expected, state] of [
    ['desktop-github-release-admission', admissionJob, 'success'],
    ['desktop-github-publish', publisherJob, 'running'],
  ] as const) {
    const matching = jobs.filter((row) => object(row) && row.name === name)
    const row = matching[0]
    requireValue(
      matching.length === 1 &&
        object(row) &&
        row.id === expected &&
        row.status === state &&
        row.ref === context.tag &&
        row.tag === true &&
        row.allow_failure === false &&
        object(row.pipeline) &&
        row.pipeline.id === pipeline &&
        object(row.commit) &&
        row.commit.id === context.source,
      'Protected release job identity refused'
    )
    const detail = await get(`${root}/jobs/${expected}`, 'release-job')
    requireValue(
      object(detail) &&
        detail.id === expected &&
        detail.name === name &&
        detail.status === state &&
        detail.ref === context.tag &&
        detail.tag === true &&
        detail.allow_failure === false &&
        object(detail.pipeline) &&
        detail.pipeline.id === pipeline &&
        object(detail.commit) &&
        detail.commit.id === context.source,
      'Protected release job detail refused'
    )
  }
  const suiteProject = await get(coordinatorRoot, 'suite-project')
  const branch = await get(`${coordinatorRoot}/repository/branches/main`, 'suite-branch')
  requireValue(
    object(suiteProject) &&
      suiteProject.id === suite &&
      suiteProject.default_branch === 'main' &&
      object(branch) &&
      branch.name === 'main' &&
      branch.protected === true,
    'Coordinator branch refused'
  )
  const coordinatorPipeline = await get(
    `${coordinatorRoot}/pipelines/${coordinator}`,
    'coordinator-pipeline'
  )
  requireValue(
    object(coordinatorPipeline) &&
      coordinatorPipeline.id === coordinator &&
      coordinatorPipeline.project_id === suite &&
      ['schedule', 'web'].includes(String(coordinatorPipeline.source)) &&
      ['success', 'failed'].includes(String(coordinatorPipeline.status)) &&
      coordinatorPipeline.ref === 'main' &&
      coordinatorPipeline.tag === false &&
      typeof coordinatorPipeline.sha === 'string' &&
      /^[a-f0-9]{40}$/.test(coordinatorPipeline.sha),
    'Coordinator pipeline refused'
  )
  const coordinatorJobs = await get(
    `${coordinatorRoot}/pipelines/${coordinator}/jobs?per_page=100`,
    'coordinator-jobs'
  )
  requireValue(
    Array.isArray(coordinatorJobs) && coordinatorJobs.length < 100,
    'Coordinator jobs refused'
  )
  const matches = coordinatorJobs.filter((row) => object(row) && row.name === 'fleet-qualification')
  const job = matches[0]
  requireValue(
    matches.length === 1 &&
      object(job) &&
      id(job.id) &&
      job.status === 'success' &&
      job.ref === 'main' &&
      job.tag === false &&
      object(job.pipeline) &&
      job.pipeline.id === coordinator &&
      job.pipeline.sha === coordinatorPipeline.sha,
    'Coordinator qualification refused'
  )
  return { admissionJob, coordinator, coordinatorJob: job.id }
}

/** Retain only metadata derived from the verified intake; never copy the private staging tree. */
export async function writePublicationArtifacts(
  projectDir: string,
  context: PreviewContext,
  receipt: Json
): Promise<void> {
  const {
    schema,
    app,
    sourceSha,
    tag,
    gitlabPipelineId,
    gitlabAdmissionJobId,
    githubRunId,
    githubRunAttempt,
    releaseAuthorized,
    artifacts,
    assets,
  } = context.intake
  const sanitized = {
    schema,
    app,
    sourceSha,
    tag,
    gitlabPipelineId,
    gitlabAdmissionJobId,
    githubRunId,
    githubRunAttempt,
    releaseAuthorized,
    artifacts: Object.fromEntries(
      Object.entries(artifacts ?? {}).map(([name, row]) => [
        name,
        { id: row?.id, jobId: row?.jobId, size: row?.size, digest: row?.digest },
      ])
    ),
    assets: assets.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
  }
  await writeFile(join(projectDir, 'hosted-intake.json'), JSON.stringify(sanitized) + '\n', {
    flag: 'wx',
    mode: 0o600,
  })
  await writeFile(
    join(projectDir, 'production-chain-publication.json'),
    JSON.stringify(receipt) + '\n',
    { flag: 'wx', mode: 0o600 }
  )
}
