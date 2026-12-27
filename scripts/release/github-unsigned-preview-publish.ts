// The unsigned GitHub preview route. It never touches stable discovery. It carries no time window:
// the daily release is authorized by fleet qualification of its exact commit. After the GitHub
// publication it moves the adea.dev Daily feed (github-daily-feed.ts).
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { KeyObject } from 'node:crypto'
import type * as SignedRelease from '@adea-ai/app-framework/signed-release'
import { Effect } from 'effect'
import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'
import { scopedHostResponse } from '../tooling/host-http.ts'
import {
  advanceGithubDaily,
  PI_PIN,
  publicFeed,
  r2Store,
  reviewedPiPin,
} from './github-daily-feed.ts'
import {
  type EvidenceStage,
  publicationIdentity,
  publicationReceipt,
  readPublicationEvidenceEffect,
  writePublicationArtifacts,
} from './production-publication-receipt.ts'

const repo = 'AndrewM-F/adea'
const policy = 'github-unsigned-preview'
const sha = /^[0-9a-f]{40}$/
const hash = /^[0-9a-f]{64}$/
const version = /^v(?:0|[1-9]\d{0,9})\.(?:0|[1-9]\d{0,9})\.(?:0|[1-9]\d{0,9})$/
const max = 2 * 1024 ** 3
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/
const platforms = {
  'linux-x64': ['linux', 'x64'],
  'linux-arm64': ['linux', 'arm64'],
  'macos-arm64': ['darwin', 'arm64'],
  'macos-x64': ['darwin', 'x64'],
  'windows-x64': ['win32', 'x64'],
} as const

type Os = (typeof platforms)[keyof typeof platforms][0]
type Arch = (typeof platforms)[keyof typeof platforms][1]

/** A flat intake asset: exactly a name, a size and a SHA-256. */
export interface PreviewAsset {
  name: string
  size: number
  sha256: string
}

/** The protected GitLab admission record, before it is checked. */
export interface PreviewAdmission {
  schema?: unknown
  app?: unknown
  projectId?: unknown
  tag?: unknown
  sourceSha?: unknown
  pipelineId?: unknown
  jobId?: unknown
  qualification?: unknown
  qualificationPipelineId?: unknown
  releasePolicy?: unknown
}

/** One hosted worker's artifact receipt, before it is checked. */
interface WorkerArtifact {
  id?: unknown
  jobId?: unknown
  size?: unknown
  digest?: string
}

/** The verified transport intake, before it is checked. */
export interface PreviewIntake {
  schema?: unknown
  app?: unknown
  sourceSha?: unknown
  tag?: unknown
  gitlabPipelineId?: unknown
  gitlabAdmissionJobId?: unknown
  githubRunId?: unknown
  githubRunAttempt?: unknown
  releaseAuthorized?: unknown
  artifacts?: Record<string, WorkerArtifact | undefined>
  assets?: unknown
}

/** What authorizePreview proved, for the steps after it. */
export interface PreviewContext {
  tag: string
  source: string
  pipeline: string
  intake: PreviewIntake & { assets: PreviewAsset[] }
  updates: Map<string, { platform: string; os: Os; arch: Arch }>
  /** Adea Server (CLI) archives the hosted cohort carries, by asset name. */
  commands: Map<string, { platform: string; os: Os; arch: Arch }>
  installers: Set<string>
  createdAt: string
}

/** The packaged updater trust configuration this script reads. */
export interface PackagedReleaseConfig {
  appId?: string
  repository?: string
  releaseFeed?: { base?: string; app?: string }
  commandArtifacts?: { cli?: { appId?: string } }
  releaseSigningKeys: Record<string, string>
}

/** The signing functions of @adea-ai/app-framework/signed-release. */
export type PreviewSigner = Pick<
  typeof SignedRelease,
  'signReleaseDescriptor' | 'verifyReleaseDescriptor'
>

/** The signed and staged payload, ready to upload. */
export interface PreparedPreview {
  assets: PreviewAsset[]
  paths: Map<string, string>
}

/** A GitHub release or release asset as the REST API returns it, before it is checked. */
interface GithubRow {
  id?: unknown
  name?: string
  tag_name?: unknown
  body?: string
  draft?: unknown
  prerelease?: unknown
  published_at?: unknown
  state?: unknown
  size?: unknown
  digest?: unknown
  assets?: unknown
}

/** A git ref or annotated tag as the REST API returns it. */
interface GithubRef {
  ref?: unknown
  sha?: unknown
  object?: { type?: unknown; sha?: string }
}

export interface PublishPorts {
  context: PreviewContext
  prepared: PreparedPreview
  gh: (method: string, path: string, body?: unknown, optional?: boolean) => Promise<unknown>
  publicRead: (path: string) => Promise<unknown>
  upload: (releaseId: number, asset: PreviewAsset, path: string) => Promise<void>
  active: () => unknown
}

function check(condition: unknown, error: string): asserts condition {
  if (!condition) throw new Error(error)
}
const installScript = (name: string) =>
  hostNative(() => readFile(resolve(import.meta.dirname, '..', name), 'utf8'))
const id = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

export function authorizePreview(
  env: NodeJS.ProcessEnv,
  admission: PreviewAdmission | null | undefined,
  intake: PreviewIntake | null | undefined
): PreviewContext {
  const { CI_COMMIT_TAG: tag, CI_COMMIT_SHA: source, CI_PIPELINE_ID: pipeline } = env
  check(
    env.GITLAB_CI === 'true' &&
      env.CI_PROJECT_ID === '88672280' &&
      env.CI_COMMIT_REF_PROTECTED === 'true' &&
      env.CI_JOB_NAME === 'desktop-github-publish' &&
      tag !== undefined &&
      version.test(tag) &&
      source !== undefined &&
      sha.test(source) &&
      pipeline !== undefined &&
      /^[1-9]\d*$/.test(pipeline) &&
      id(Number(pipeline)),
    'Requires the dedicated protected Adea GitLab tag job'
  )
  const createdAt = env.CI_PIPELINE_CREATED_AT
  check(
    typeof createdAt === 'string' && utc.test(createdAt) && Number.isFinite(Date.parse(createdAt)),
    'Missing protected GitLab pipeline creation time'
  )
  check(
    admission?.schema === 'adea/hosted-desktop-admission/v1' &&
      admission.app === 'adea' &&
      admission.projectId === 88672280 &&
      admission.tag === tag &&
      admission.sourceSha === source &&
      admission.pipelineId === Number(pipeline) &&
      id(admission.jobId) &&
      admission.qualification === 'passed' &&
      id(admission.qualificationPipelineId) &&
      admission.releasePolicy === policy &&
      !Object.hasOwn(admission, 'previewExpiresAt'),
    'Missing exact protected unsigned-preview admission'
  )
  check(
    intake?.schema === 'adea/hosted-desktop-intake/v1' &&
      intake.app === 'adea' &&
      intake.sourceSha === source &&
      intake.tag === tag &&
      intake.gitlabPipelineId === admission.pipelineId &&
      intake.gitlabAdmissionJobId === admission.jobId &&
      id(intake.githubRunId) &&
      // Intake accepts a second attempt only after GitHub lost a hosted runner in the first.
      (intake.githubRunAttempt === 1 || intake.githubRunAttempt === 2) &&
      intake.releaseAuthorized === false,
    'The exact verified transport intake is missing'
  )
  const evidence = intake.artifacts ?? {}
  check(Object.keys(evidence).length === 5, 'The exact five hosted worker receipts are missing')
  const artifactIds = new Set<unknown>()
  const jobIds = new Set<unknown>()
  const required = new Set<string>()
  const allowed = new Set<string>()
  const updates: PreviewContext['updates'] = new Map()
  const commandTargets: PreviewContext['commands'] = new Map()
  const installers = new Set<string>()
  for (const [platform, [os, arch]] of Object.entries(platforms)) {
    const row = evidence[platform]
    check(
      row &&
        id(row.id) &&
        id(row.jobId) &&
        id(row.size) &&
        /^sha256:[0-9a-f]{64}$/.test(row.digest ?? '') &&
        !artifactIds.has(row.id) &&
        !jobIds.has(row.jobId),
      'Invalid or reused hosted worker evidence'
    )
    artifactIds.add(row.id)
    jobIds.add(row.jobId)
    const stem = `Adea-${tag}-${platform}`
    const archive = stem + (os === 'darwin' ? '.app.tar.zst' : '.tar.zst')
    updates.set(archive, { platform, os, arch })
    required.add(archive)
    for (const format of os === 'darwin'
      ? ['.dmg']
      : os === 'win32'
        ? ['-Setup.exe']
        : ['.AppImage', '.deb']) {
      required.add(stem + format)
      installers.add(stem + format)
    }
    if (platform === 'linux-x64') installers.add(stem + '-Setup.tar.gz')
    const command = `adea-cli-${tag}-${platform}.tar.gz`
    commandTargets.set(command, { platform, os, arch })
    allowed.add(command)
    if (os === 'linux') allowed.add(stem + '-Setup.tar.gz')
    if (os === 'win32') allowed.add(stem + '-Setup.zip')
  }
  for (const name of required) allowed.add(name)
  check(
    Array.isArray(intake.assets) && intake.assets.length <= allowed.size,
    'Invalid flat intake assets'
  )
  const present = new Set<string>()
  const assets = intake.assets as (Partial<PreviewAsset> | null)[]
  for (const asset of assets) {
    check(
      asset &&
        asset.name !== undefined &&
        Object.keys(asset).length === 3 &&
        allowed.has(asset.name) &&
        !present.has(asset.name) &&
        id(asset.size) &&
        asset.size < max &&
        hash.test(asset.sha256 ?? ''),
      'Unexpected, duplicate or invalid preview asset'
    )
    present.add(asset.name)
  }
  check(
    [...required].every((name) => present.has(name)),
    'Incomplete five-platform installer/updater cohort'
  )
  return {
    tag,
    source,
    pipeline,
    intake: intake as PreviewContext['intake'],
    updates,
    commands: new Map([...commandTargets].filter(([name]) => present.has(name))),
    installers,
    createdAt,
  }
}

const fileIdentity = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'] as const

function inspectFileEffect(
  directory: string,
  asset: PreviewAsset
): Effect.Effect<string, HostOperationFailure | Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const path = join(directory, asset.name)
      const input = yield* Effect.acquireRelease(
        hostNative(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW)),
        (owned) => hostNative(() => owned.close()).pipe(Effect.ignore)
      )
      const before = yield* hostNative(() => input.stat({ bigint: true }))
      yield* hostSync(() =>
        check(
          before.isFile() && before.nlink === 1n && before.size === BigInt(asset.size),
          'Artifact is not an exact regular staging file'
        )
      )
      const { size, sha256 } = yield* hostNative(async (signal) => {
        const digest = createHash('sha256')
        let readSize = 0
        const stream = input.createReadStream({ autoClose: false })
        const onAbort = () => stream.destroy()
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          for await (const chunk of stream) {
            readSize += chunk.length
            check(readSize <= asset.size, 'Artifact grew during inspection')
            digest.update(chunk)
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
        return { size: readSize, sha256: digest.digest('hex') }
      })
      const [after, named] = yield* Effect.all(
        [
          hostNative(() => input.stat({ bigint: true })),
          hostNative(() => lstat(path, { bigint: true })),
        ],
        { concurrency: 'unbounded' }
      )
      yield* hostSync(() =>
        check(
          size === asset.size &&
            sha256 === asset.sha256 &&
            fileIdentity.every(
              (field) => before[field] === after[field] && before[field] === named[field]
            ),
          'Artifact bytes or identity changed after intake'
        )
      )
      return path
    })
  )
}

function localJsonEffect(
  path: string,
  bound = 256 * 1024
): Effect.Effect<unknown, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const before = yield* hostNative(() => lstat(path))
    yield* hostSync(() =>
      check(
        before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= bound,
        'Invalid protected release evidence file'
      )
    )
    const bytes = yield* hostNative(() => readFile(path))
    yield* hostSync(() => check(bytes.length === before.size, 'Protected release evidence changed'))
    return yield* hostSync(() => JSON.parse(bytes.toString('utf8')) as unknown)
  })
}

function stagePreviewEffect(
  context: PreviewContext,
  directory: string,
  scratch: string,
  signer: PreviewSigner,
  config: PackagedReleaseConfig,
  signingKey: KeyObject
): Effect.Effect<PreparedPreview, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const { tag, source, pipeline, updates, commands, intake, installers, createdAt } = context
    yield* hostSync(() =>
      check(
        config.appId === 'dev.adea.desktop' &&
          config.repository === 'adea-ai/adea' &&
          config.releaseFeed?.base === 'https://adea.dev/releases/' &&
          config.releaseFeed.app === 'adea' &&
          (commands.size === 0 || config.commandArtifacts?.cli?.appId === 'dev.adea.cli'),
        'Unexpected packaged updater trust configuration'
      )
    )
    const keys = new Map(Object.entries(config.releaseSigningKeys))
    yield* hostSync(() =>
      check(keys.size === 1, 'Expected exactly one active packaged updater signing key')
    )
    const [keyId] = keys.keys()
    const local = yield* hostNative(() => readdir(directory))
    yield* hostSync(() =>
      check(
        local.length === intake.assets.length + 1 && local.includes('hosted-intake.json'),
        'Unexpected staging files'
      )
    )
    const paths = new Map<string, string>()
    for (const asset of intake.assets)
      paths.set(asset.name, yield* inspectFileEffect(directory, asset))
    const assets = [...intake.assets]
    const stageBytes = (
      name: string,
      contents: Buffer
    ): Effect.Effect<void, HostOperationFailure> =>
      Effect.gen(function* () {
        const path = join(scratch, name)
        yield* hostNative(() => writeFile(path, contents, { flag: 'wx', mode: 0o600 }))
        assets.push({
          name,
          size: contents.length,
          sha256: createHash('sha256').update(contents).digest('hex'),
        })
        paths.set(name, path)
      })
    const stageJson = (name: string, data: unknown) =>
      stageBytes(name, Buffer.from(JSON.stringify(data) + '\n'))
    for (const asset of intake.assets) {
      // `adea update` follows cli-daily-<platform>.json under its own app identity.
      const command = commands.get(asset.name)
      const target = updates.get(asset.name) ?? command
      if (!target) continue
      // The configuration check above pinned both app identities and the repository.
      const trust = {
        appId: (command ? config.commandArtifacts?.cli?.appId : config.appId) as string,
        repository: config.repository as string,
        channel: 'daily' as const,
        platform: target.os,
        arch: target.arch,
        feed: 'https://adea.dev/releases/adea/',
        keys,
      }
      const { feed, keys: _keys, ...identity } = trust
      const envelope = yield* hostSync(() =>
        signer.signReleaseDescriptor(
          {
            ...identity,
            schema: 2,
            tag,
            version: tag.slice(1),
            sourceSha: source,
            workflowSha: source,
            runId: pipeline,
            runAttempt: 1,
            keyId: keyId!,
            asset: { ...asset, url: `${feed}${tag}/${asset.name}` },
          },
          signingKey
        )
      )
      yield* hostSync(() =>
        check(
          signer.verifyReleaseDescriptor(envelope, trust)?.ok,
          'Preview updater descriptor is not trusted by the packaged app'
        )
      )
      yield* stageJson(`${command ? 'cli-' : ''}daily-${target.platform}.json`, envelope)
    }
    // Generated here only. The hosted workers cannot supply the runtime pin.
    yield* stageBytes(PI_PIN, yield* hostSync(reviewedPiPin))
    // The website expects a receipt on this exact GitHub tag. Use the protected pipeline time to
    // keep retries byte-identical; Stable soak must use GitHub's actual public publication time.
    const filteredInstallers = intake.assets.filter((asset) => installers.has(asset.name))
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    const sortedInstallers = filteredInstallers.sort((a, b) => a.name.localeCompare(b.name))
    yield* stageJson(`Adea-${tag}-installer-receipt.json`, {
      schema: 'adea/github-installer-receipt/v1',
      app: 'adea',
      repository: repo,
      tag,
      sourceSha: source,
      channel: 'daily',
      pipelineId: Number(pipeline),
      publishedAt: new Date(createdAt).toISOString(),
      assets: sortedInstallers,
    })
    return { assets, paths }
  })
}

export function stagePreview(
  context: PreviewContext,
  directory: string,
  scratch: string,
  signer: PreviewSigner,
  config: PackagedReleaseConfig,
  signingKey: KeyObject
): Promise<PreparedPreview> {
  return runHostEffect(stagePreviewEffect(context, directory, scratch, signer, config, signingKey))
}

interface PublishEffectPorts {
  context: PreviewContext
  prepared: PreparedPreview
  gh: (
    method: string,
    path: string,
    body?: unknown,
    optional?: boolean
  ) => Effect.Effect<unknown, HostOperationFailure | Error>
  publicRead: (path: string) => Effect.Effect<unknown, HostOperationFailure | Error>
  upload: (
    releaseId: number,
    asset: PreviewAsset,
    path: string
  ) => Effect.Effect<void, HostOperationFailure | Error>
  active: () => Effect.Effect<unknown, HostOperationFailure | Error>
}

function publishPreviewEffect({
  context,
  prepared,
  gh,
  publicRead,
  upload,
  active,
}: PublishEffectPorts): Effect.Effect<
  { releaseId: number; assets: number[]; publishedAt: string },
  HostOperationFailure | Error
> {
  return Effect.gen(function* () {
    const { tag, source, pipeline } = context
    const marker = `<!-- adea-gitlab-unsigned-preview:${source}:${pipeline} -->`
    const installerMarker = `<!-- adea-gitlab-installer-mirror:${source} -->`
    const body = `Adea desktop preview. macOS installers are not Developer ID-signed/notarized; Windows has no Authenticode signature. Verify the installer independently before use. This is not a Stable release.\n\n${marker}\n${installerMarker}`
    const expected = new Map(prepared.assets.map((asset) => [asset.name, asset]))
    yield* hostSync(() =>
      check(
        expected.size === prepared.assets.length && expected.size < 100,
        'Prepared preview assets are duplicate or unbounded'
      )
    )
    const exactTag = (): Effect.Effect<void, HostOperationFailure | Error> =>
      Effect.gen(function* () {
        const ref = (yield* gh('GET', `/git/ref/tags/${tag}`)) as GithubRef | null
        yield* hostSync(() =>
          check(
            ref?.ref === `refs/tags/${tag}` && ref.object && sha.test(ref.object.sha ?? ''),
            'GitHub does not have the exact protected release tag'
          )
        )
        const refObj = ref!.object!
        const peeled =
          refObj.type === 'tag'
            ? ((yield* gh('GET', `/git/tags/${refObj.sha}`)) as GithubRef | null)
            : null
        const object = peeled && peeled.sha === refObj.sha ? peeled.object : refObj
        yield* hostSync(() =>
          check(
            object?.type === 'commit' && object.sha === source,
            'GitHub does not have the exact protected release commit'
          )
        )
      })
    const validate = (rows: unknown): Map<string, number> => {
      check(Array.isArray(rows) && rows.length < 100, 'Unbounded GitHub asset inventory')
      const present = new Map<string, number>()
      const ids = new Set<number>()
      for (const row of rows as (GithubRow | null)[]) {
        const asset = expected.get(row?.name ?? '')
        check(
          asset &&
            row &&
            row.name !== undefined &&
            id(row.id) &&
            !ids.has(row.id) &&
            !present.has(row.name) &&
            row.state === 'uploaded' &&
            row.size === asset.size &&
            row.digest === `sha256:${asset.sha256}`,
          'GitHub asset is unexpected or its SHA/size changed'
        )
        ids.add(row.id)
        present.set(row.name, row.id)
      }
      return present
    }
    yield* active()
    yield* exactTag()
    let release = (yield* gh('GET', `/releases/tags/${tag}`, null, true)) as GithubRow | null
    if (!release) {
      // The by-tag endpoint is not a complete draft inventory. Never create a
      // second release when an earlier owned draft may be awaiting verification.
      for (let page = 1; page <= 10; page++) {
        const rows: unknown = yield* gh('GET', `/releases?per_page=100&page=${page}`)
        yield* hostSync(() =>
          check(Array.isArray(rows) && rows.length <= 100, 'Invalid GitHub release listing')
        )
        const list = rows as (GithubRow | null)[]
        const matches = list.filter((candidate) => candidate?.tag_name === tag)
        yield* hostSync(() =>
          check(
            matches.length <= 1 && !(release && matches.length),
            'Ambiguous GitHub release listing'
          )
        )
        release ??= matches[0] ?? null
        if (list.length < 100) break
        yield* hostSync(() => check(page < 10, 'GitHub draft lookup is unbounded'))
      }
    }
    if (!release) {
      yield* active()
      yield* exactTag()
      yield* active()
      release = (yield* gh('POST', '/releases', {
        tag_name: tag,
        name: tag,
        body,
        draft: true,
        prerelease: true,
        make_latest: 'false',
      })) as GithubRow | null
    }
    yield* hostSync(() =>
      check(
        release &&
          id(release.id) &&
          release.tag_name === tag &&
          typeof release.draft === 'boolean' &&
          release.prerelease === true &&
          release.body?.split('\n').includes(marker) &&
          release.body.split('\n').includes(installerMarker),
        'Refusing to use a Stable or foreign GitHub release'
      )
    )
    const releaseId = release!.id as number
    const readAssets = () =>
      gh('GET', `/releases/${releaseId}/assets?per_page=100`).pipe(
        Effect.flatMap((rows) => hostSync(() => validate(rows)))
      )
    let present = yield* readAssets()
    if (release!.draft) {
      for (const asset of expected.values()) {
        if (present.has(asset.name)) continue
        const file = prepared.paths.get(asset.name)
        yield* hostSync(() => check(file, 'Prepared GitHub payload is missing'))
        // Rehash the actual bytes being handed to the upload port, not only the
        // upstream transport receipt. The private signer workspace is exclusive.
        yield* inspectFileEffect(dirname(file!), asset)
        yield* active()
        yield* upload(releaseId, asset, file!)
      }
      present = yield* readAssets()
      yield* hostSync(() =>
        check(present.size === expected.size, 'GitHub draft is missing verified assets')
      )
      yield* exactTag()
      yield* active()
      const result = (yield* gh('PATCH', `/releases/${releaseId}`, {
        name: tag,
        draft: false,
        prerelease: true,
        make_latest: 'false',
      })) as GithubRow | null
      yield* hostSync(() =>
        check(
          result?.id === releaseId &&
            result.tag_name === tag &&
            result.draft === false &&
            result.prerelease === true,
          'GitHub preview did not publish as expected'
        )
      )
    }
    yield* hostSync(() =>
      check(present.size === expected.size, 'GitHub preview assets are incomplete')
    )
    const view = (yield* publicRead(`/releases/tags/${tag}`)) as GithubRow | null
    yield* hostSync(() =>
      check(
        view?.id === releaseId &&
          view.tag_name === tag &&
          view.draft === false &&
          view.prerelease === true &&
          view.body?.split('\n').includes(marker) &&
          view.body.split('\n').includes(installerMarker),
        'Unsigned preview is not public on the exact release ID'
      )
    )
    const publicAssets = yield* hostSync(() => validate(view!.assets))
    yield* hostSync(() =>
      check(
        publicAssets.size === present.size &&
          [...present].every(([name, assetId]) => publicAssets.get(name) === assetId),
        'Exact uploaded assets are not visible without the release token'
      )
    )
    const publishedAt = view!.published_at
    yield* hostSync(() =>
      check(
        typeof publishedAt === 'string' &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(publishedAt) &&
          Number.isFinite(Date.parse(publishedAt)) &&
          new Date(publishedAt).toISOString().replace('.000Z', 'Z') === publishedAt,
        'Invalid GitHub publication timestamp'
      )
    )
    yield* exactTag()
    return { releaseId, assets: [...publicAssets.values()], publishedAt: publishedAt as string }
  })
}

export function publishPreview({
  context,
  prepared,
  gh,
  publicRead,
  upload,
  active,
}: PublishPorts): Promise<{ releaseId: number; assets: number[]; publishedAt: string }> {
  return runHostEffect(
    publishPreviewEffect({
      context,
      prepared,
      gh: (method, path, body, optional) => hostNative(() => gh(method, path, body, optional)),
      publicRead: (path) => hostNative(() => publicRead(path)),
      upload: (releaseId, asset, path) => hostNative(() => upload(releaseId, asset, path)),
      active: () => hostSync(() => active()),
    })
  )
}

function mainEffect(): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const [incoming, evidence, ...extra] = process.argv.slice(2)
      yield* hostSync(() =>
        check(
          incoming && evidence && extra.length === 0,
          'Usage: github-unsigned-preview-publish.ts PRIVATE_INTAKE ADMISSION_JSON'
        )
      )
      const directory = resolve(incoming!)
      for (const path of [directory, dirname(directory)]) {
        const stat = yield* hostNative(() => lstat(path))
        yield* hostSync(() =>
          check(
            stat.isDirectory() &&
              stat.uid === (process.getuid as () => number)() &&
              (stat.mode & 0o077) === 0,
            'Expected a protected private staging directory'
          )
        )
      }
      const admission = (yield* localJsonEffect(resolve(evidence!))) as PreviewAdmission | null
      const intake = (yield* localJsonEffect(
        join(directory, 'hosted-intake.json')
      )) as PreviewIntake | null
      const active = () => hostSync(() => authorizePreview(process.env, admission, intake))
      const context = yield* active()
      // Bind the imported checkout bytes to the exact admitted source before any upload.
      yield* hostSync(() => {
        const committed = execFileSync(
          'git',
          [
            '--no-replace-objects',
            'cat-file',
            'blob',
            `${context.source}:apps/desktop/shell/src/pi-device/${PI_PIN}`,
          ],
          { cwd: resolve(import.meta.dirname, '../..'), maxBuffer: 4096, timeout: 10000 }
        )
        check(reviewedPiPin().equals(committed), 'Pi host pin differs from admitted source')
      })
      const token = process.env.ADEA_GITHUB_RELEASE_TOKEN
      const signing = process.env.DESKTOP_UPDATE_SIGNING_KEY_B64
      yield* hostSync(() =>
        check(
          token && signing,
          'Missing existing protected GitHub release or updater signing credential'
        )
      )
      const signer = yield* hostNative(() => import('@adea-ai/app-framework/signed-release'))
      const signingKey = yield* hostSync(() => createPrivateKey(Buffer.from(signing!, 'base64')))
      yield* hostSync(() =>
        check(signingKey.asymmetricKeyType === 'ed25519', 'Invalid protected updater key type')
      )
      const config = (yield* localJsonEffect(
        resolve('apps/desktop/release-config.json')
      )) as PackagedReleaseConfig
      const scratch = yield* Effect.acquireRelease(
        hostNative(() => mkdtemp(join(dirname(directory), 'preview-sign-'))),
        (dir) => hostNative(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignore)
      )
      const prepared = yield* stagePreviewEffect(
        context,
        directory,
        scratch,
        signer,
        config,
        signingKey
      )
      const opts: RequestInit = {
        redirect: 'error',
        cache: 'no-store',
      }
      const api = `https://api.github.com/repos/${repo}`
      const apiHeaders = {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      }
      const authorized = { ...apiHeaders, authorization: `Bearer ${token}` }
      const receipt = yield* publishPreviewEffect({
        context,
        prepared,
        active,
        gh: (method, path, body, optional = false) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { response } = yield* scopedHostResponse((signal) =>
                fetch(api + path, {
                  ...opts,
                  signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
                  method,
                  headers: { ...authorized, 'content-type': 'application/json' },
                  ...(body == null ? {} : { body: JSON.stringify(body) }),
                })
              )
              if (optional && response.status === 404) return null
              yield* hostSync(() =>
                check(response.ok, `GitHub release request returned HTTP ${response.status}`)
              )
              return yield* hostNative(() => response.json())
            })
          ),
        publicRead: (path) =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 3; attempt++) {
              const result = yield* Effect.scoped(
                Effect.gen(function* () {
                  const { response } = yield* scopedHostResponse((signal) =>
                    fetch(api + path, {
                      ...opts,
                      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
                      headers: apiHeaders,
                      credentials: 'omit',
                    })
                  )
                  if (response.ok)
                    return { done: true as const, value: yield* hostNative(() => response.json()) }
                  return {
                    done: response.status !== 404 || attempt === 2,
                    value: null as unknown,
                  }
                })
              )
              if (result.done) return result.value
              yield* Effect.sleep(2_000)
            }
            return null
          }),
        upload: (releaseId, asset, path) =>
          Effect.scoped(
            Effect.gen(function* () {
              const where = `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(asset.name)}`
              const { response } = yield* scopedHostResponse((signal) =>
                fetch(where, {
                  ...opts,
                  signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
                  method: 'POST',
                  headers: {
                    ...authorized,
                    'content-type': asset.name.endsWith('.json')
                      ? 'application/json'
                      : 'application/octet-stream',
                    'content-length': String(asset.size),
                  },
                  body: Bun.file(path),
                })
              )
              yield* hostSync(() =>
                check(
                  response.status === 201,
                  `GitHub preview upload returned HTTP ${response.status}`
                )
              )
            })
          ),
      })
      console.log(
        JSON.stringify({ policy, tag: context.tag, sourceSha: context.source, ...receipt })
      )
      // The protected publication is the qualified Daily: point adea.dev at it. The job runs from
      // the released commit, so its install scripts are the release's own.
      const installers = {
        'install.sh': yield* installScript('install.sh'),
        'install.ps1': yield* installScript('install.ps1'),
      }
      yield* hostNative(() =>
        advanceGithubDaily({
          app: 'adea',
          tag: context.tag,
          sourceSha: context.source,
          publishedAt: receipt.publishedAt,
          assets: prepared.assets,
          installers,
          store: r2Store(process.env),
          readPublic: publicFeed(),
        })
      )
      // Evidence only: the publication and Daily advance above already succeeded, so a receipt
      // failure is reported but never fails the publisher. Missing artifacts keep the handoff closed.
      yield* hostNative(async (signal) => {
        try {
          const evidenceToken =
            process.env.DESKTOP_GITLAB_ADMISSION_READ_TOKEN || process.env.CI_JOB_TOKEN
          const job = Number(process.env.CI_JOB_ID)
          const projectDir = process.env.CI_PROJECT_DIR
          check(
            evidenceToken &&
              id(job) &&
              projectDir &&
              resolve(projectDir) === projectDir &&
              process.env.DESKTOP_GITHUB_UNSIGNED_PREVIEW === '1',
            'Missing protected publication receipt context'
          )
          const read = (stage: EvidenceStage, url: string, headers: Record<string, string> = {}) =>
            runHostEffect(readPublicationEvidenceEffect(url, headers, fetch, stage), signal)
          const identity = await publicationIdentity({
            context,
            admission: admission as Record<string, unknown>,
            publisherJob: job,
            get: (path, stage) =>
              read(stage, `https://gitlab.com/api/v4${path}`, {
                [process.env.DESKTOP_GITLAB_ADMISSION_READ_TOKEN ? 'PRIVATE-TOKEN' : 'JOB-TOKEN']:
                  evidenceToken,
              }),
          })
          const completionReceipt = await publicationReceipt({
            context,
            ...identity,
            publisherJob: job,
            publishedAssets: prepared.assets,
            github: (path, stage) =>
              read(stage, `https://api.github.com${path}`, {
                accept: 'application/vnd.github+json',
              }),
            daily: (path, stage) =>
              read(stage, `https://adea.dev/releases${path}`, { accept: 'application/json' }),
          })
          signal.throwIfAborted()
          await writePublicationArtifacts(projectDir, context, completionReceipt)
        } catch (error) {
          console.error(
            `Production publication receipt not retained: ${
              error instanceof Error ? error.message : 'unknown error'
            }`
          )
        }
      })
    })
  )
}

if (import.meta.main) {
  try {
    await runHostMain(mainEffect())
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'GitHub preview verification failed')
    process.exitCode = 1
  }
}
