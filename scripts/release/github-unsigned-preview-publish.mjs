// The unsigned GitHub preview route. It never touches stable discovery. It carries no time window:
// the daily release is authorized by fleet qualification of its exact commit. After the GitHub
// publication it moves the adea.dev Daily feed (github-daily-feed.mjs).
import { createHash, createPrivateKey } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { advanceGithubDaily, publicFeed, r2Store } from './github-daily-feed.mjs'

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
}
const check = (condition, error) => {
  if (!condition) throw new Error(error)
}
const id = (value) => Number.isSafeInteger(value) && value > 0

export function authorizePreview(env, admission, intake) {
  const { CI_COMMIT_TAG: tag, CI_COMMIT_SHA: source, CI_PIPELINE_ID: pipeline } = env
  check(
    env.GITLAB_CI === 'true' &&
      env.CI_PROJECT_ID === '88672280' &&
      env.CI_COMMIT_REF_PROTECTED === 'true' &&
      env.CI_JOB_NAME === 'desktop-github-publish' &&
      version.test(tag ?? '') &&
      sha.test(source ?? '') &&
      /^[1-9]\d*$/.test(pipeline ?? '') &&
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
      intake.githubRunAttempt === 1 &&
      intake.releaseAuthorized === false,
    'The exact verified transport intake is missing'
  )
  const evidence = intake.artifacts ?? {}
  check(Object.keys(evidence).length === 5, 'The exact five hosted worker receipts are missing')
  const artifactIds = new Set()
  const jobIds = new Set()
  const required = new Set()
  const allowed = new Set()
  const updates = new Map()
  const installers = new Set()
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
    allowed.add(`adea-cli-${tag}-${platform}.tar.gz`)
    if (os === 'linux') allowed.add(stem + '-Setup.tar.gz')
    if (os === 'win32') allowed.add(stem + '-Setup.zip')
  }
  for (const name of required) allowed.add(name)
  check(
    Array.isArray(intake.assets) && intake.assets.length <= allowed.size,
    'Invalid flat intake assets'
  )
  const present = new Set()
  for (const asset of intake.assets) {
    check(
      asset &&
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
  return { tag, source, pipeline, intake, updates, installers, createdAt }
}

async function inspectFile(directory, asset) {
  const path = join(directory, asset.name)
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await input.stat({ bigint: true })
    check(
      before.isFile() && before.nlink === 1n && before.size === BigInt(asset.size),
      'Artifact is not an exact regular staging file'
    )
    const digest = createHash('sha256')
    let size = 0
    for await (const chunk of input.createReadStream({ autoClose: false })) {
      size += chunk.length
      check(size <= asset.size, 'Artifact grew during inspection')
      digest.update(chunk)
    }
    const [after, named] = await Promise.all([
      input.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ])
    check(
      size === asset.size &&
        digest.digest('hex') === asset.sha256 &&
        ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(
          (field) => before[field] === after[field] && before[field] === named[field]
        ),
      'Artifact bytes or identity changed after intake'
    )
    return path
  } finally {
    await input.close()
  }
}

async function localJson(path, bound = 256 * 1024) {
  const before = await lstat(path)
  check(
    before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= bound,
    'Invalid protected release evidence file'
  )
  const bytes = await readFile(path)
  check(bytes.length === before.size, 'Protected release evidence changed')
  return JSON.parse(bytes)
}

export async function stagePreview(context, directory, scratch, signer, config, signingKey) {
  const { tag, source, pipeline, updates, intake, installers, createdAt } = context
  check(
    config.appId === 'dev.adea.desktop' &&
      config.repository === 'adea-ai/adea' &&
      config.releaseFeed?.base === 'https://adea.dev/releases/' &&
      config.releaseFeed.app === 'adea',
    'Unexpected packaged updater trust configuration'
  )
  const keys = new Map(Object.entries(config.releaseSigningKeys))
  check(keys.size === 1, 'Expected exactly one active packaged updater signing key')
  const [keyId] = keys.keys()
  const local = await readdir(directory)
  check(
    local.length === intake.assets.length + 1 && local.includes('hosted-intake.json'),
    'Unexpected staging files'
  )
  const paths = new Map()
  for (const asset of intake.assets) paths.set(asset.name, await inspectFile(directory, asset))
  const assets = [...intake.assets]
  async function stageJson(name, data) {
    const contents = Buffer.from(JSON.stringify(data) + '\n')
    const path = join(scratch, name)
    await writeFile(path, contents, { flag: 'wx', mode: 0o600 })
    assets.push({
      name,
      size: contents.length,
      sha256: createHash('sha256').update(contents).digest('hex'),
    })
    paths.set(name, path)
  }
  for (const asset of intake.assets) {
    const target = updates.get(asset.name)
    if (!target) continue
    const trust = {
      appId: config.appId,
      repository: config.repository,
      channel: 'daily',
      platform: target.os,
      arch: target.arch,
      feed: 'https://adea.dev/releases/adea/',
      keys,
    }
    const { feed, keys: _keys, ...identity } = trust
    const envelope = signer.signReleaseDescriptor(
      {
        ...identity,
        schema: 2,
        tag,
        version: tag.slice(1),
        sourceSha: source,
        workflowSha: source,
        runId: pipeline,
        runAttempt: 1,
        keyId,
        asset: { ...asset, url: `${feed}${tag}/${asset.name}` },
      },
      signingKey
    )
    check(
      signer.verifyReleaseDescriptor(envelope, trust)?.ok,
      'Preview updater descriptor is not trusted by the packaged app'
    )
    await stageJson(`daily-${target.platform}.json`, envelope)
  }
  // The website expects a receipt on this exact GitHub tag. Use the protected pipeline time to
  // keep retries byte-identical; Stable soak must use GitHub's actual public publication time.
  await stageJson(`Adea-${tag}-installer-receipt.json`, {
    schema: 'adea/github-installer-receipt/v1',
    app: 'adea',
    repository: repo,
    tag,
    sourceSha: source,
    channel: 'daily',
    pipelineId: Number(pipeline),
    publishedAt: new Date(createdAt).toISOString(),
    assets: intake.assets
      .filter((asset) => installers.has(asset.name))
      .toSorted((a, b) => a.name.localeCompare(b.name)),
  })
  return { assets, paths }
}

export async function publishPreview({ context, prepared, gh, publicRead, upload, active }) {
  const { tag, source, pipeline } = context
  const marker = `<!-- adea-gitlab-unsigned-preview:${source}:${pipeline} -->`
  const installerMarker = `<!-- adea-gitlab-installer-mirror:${source} -->`
  const body = `Adea desktop preview. macOS installers are not Developer ID-signed/notarized; Windows has no Authenticode signature. Verify the installer independently before use. This is not a Stable release.\n\n${marker}\n${installerMarker}`
  const expected = new Map(prepared.assets.map((asset) => [asset.name, asset]))
  check(
    expected.size === prepared.assets.length && expected.size < 100,
    'Prepared preview assets are duplicate or unbounded'
  )
  const exactTag = async () => {
    const ref = await gh('GET', `/git/ref/tags/${tag}`)
    check(
      ref?.ref === `refs/tags/${tag}` && sha.test(ref.object?.sha ?? ''),
      'GitHub does not have the exact protected release tag'
    )
    const peeled = ref.object.type === 'tag' ? await gh('GET', `/git/tags/${ref.object.sha}`) : null
    const object = peeled?.sha === ref.object.sha ? peeled.object : ref.object
    check(
      object?.type === 'commit' && object.sha === source,
      'GitHub does not have the exact protected release commit'
    )
  }
  const validate = (rows) => {
    check(Array.isArray(rows) && rows.length < 100, 'Unbounded GitHub asset inventory')
    const present = new Map()
    const ids = new Set()
    for (const row of rows) {
      const asset = expected.get(row?.name)
      check(
        asset &&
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
  active()
  await exactTag()
  let release = await gh('GET', `/releases/tags/${tag}`, null, true)
  if (!release) {
    // The by-tag endpoint is not a complete draft inventory. Never create a
    // second release when an earlier owned draft may be awaiting verification.
    for (let page = 1; page <= 10; page++) {
      const rows = await gh('GET', `/releases?per_page=100&page=${page}`)
      check(Array.isArray(rows) && rows.length <= 100, 'Invalid GitHub release listing')
      const matches = rows.filter((candidate) => candidate?.tag_name === tag)
      check(matches.length <= 1 && !(release && matches.length), 'Ambiguous GitHub release listing')
      release ??= matches[0]
      if (rows.length < 100) break
      check(page < 10, 'GitHub draft lookup is unbounded')
    }
  }
  if (!release) {
    active()
    await exactTag()
    active()
    release = await gh('POST', '/releases', {
      tag_name: tag,
      name: `Adea ${tag} unsigned preview`,
      body,
      draft: true,
      prerelease: true,
      make_latest: 'false',
    })
  }
  check(
    id(release?.id) &&
      release.tag_name === tag &&
      typeof release.draft === 'boolean' &&
      release.prerelease === true &&
      release.body?.split('\n').includes(marker) &&
      release.body.split('\n').includes(installerMarker),
    'Refusing to use a Stable or foreign GitHub release'
  )
  const readAssets = async () =>
    validate(await gh('GET', `/releases/${release.id}/assets?per_page=100`))
  let present = await readAssets()
  if (release.draft) {
    for (const asset of expected.values()) {
      if (present.has(asset.name)) continue
      const file = prepared.paths.get(asset.name)
      check(file, 'Prepared GitHub payload is missing')
      // Rehash the actual bytes being handed to the upload port, not only the
      // upstream transport receipt. The private signer workspace is exclusive.
      await inspectFile(dirname(file), asset)
      active()
      await upload(release.id, asset, file)
    }
    present = await readAssets()
    check(present.size === expected.size, 'GitHub draft is missing verified assets')
    await exactTag()
    active()
    const result = await gh('PATCH', `/releases/${release.id}`, {
      draft: false,
      prerelease: true,
      make_latest: 'false',
    })
    check(
      result?.id === release.id &&
        result.tag_name === tag &&
        result.draft === false &&
        result.prerelease === true,
      'GitHub preview did not publish as expected'
    )
  }
  check(present.size === expected.size, 'GitHub preview assets are incomplete')
  const view = await publicRead(`/releases/tags/${tag}`)
  check(
    view?.id === release.id &&
      view.tag_name === tag &&
      view.draft === false &&
      view.prerelease === true &&
      view.body?.split('\n').includes(marker) &&
      view.body.split('\n').includes(installerMarker),
    'Unsigned preview is not public on the exact release ID'
  )
  const publicAssets = validate(view.assets)
  check(
    publicAssets.size === present.size &&
      [...present].every(([name, assetId]) => publicAssets.get(name) === assetId),
    'Exact uploaded assets are not visible without the release token'
  )
  await exactTag()
  return { releaseId: release.id, assets: [...publicAssets.values()] }
}

async function main() {
  const [incoming, evidence, ...extra] = process.argv.slice(2)
  check(
    incoming && evidence && extra.length === 0,
    'Usage: github-unsigned-preview-publish.mjs PRIVATE_INTAKE ADMISSION_JSON'
  )
  const directory = resolve(incoming)
  for (const path of [directory, dirname(directory)]) {
    const stat = await lstat(path)
    check(
      stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
      'Expected a protected private staging directory'
    )
  }
  const admission = await localJson(resolve(evidence))
  const intake = await localJson(join(directory, 'hosted-intake.json'))
  const active = () => authorizePreview(process.env, admission, intake)
  const context = active()
  const token = process.env.ADEA_GITHUB_RELEASE_TOKEN
  const signing = process.env.DESKTOP_UPDATE_SIGNING_KEY_B64
  check(token && signing, 'Missing existing protected GitHub release or updater signing credential')
  const signer = await import('@adea-ai/app-framework/signed-release')
  const signingKey = createPrivateKey(Buffer.from(signing, 'base64'))
  check(signingKey.asymmetricKeyType === 'ed25519', 'Invalid protected updater key type')
  const config = await localJson(resolve('apps/desktop/release-config.json'))
  const scratch = await mkdtemp(join(dirname(directory), 'preview-sign-'))
  try {
    const prepared = await stagePreview(context, directory, scratch, signer, config, signingKey)
    const opts = { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(300_000) }
    const api = `https://api.github.com/repos/${repo}`
    const apiHeaders = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    }
    const authorized = { ...apiHeaders, authorization: `Bearer ${token}` }
    const receipt = await publishPreview({
      context,
      prepared,
      active,
      async gh(method, path, body, optional = false) {
        const response = await fetch(api + path, {
          ...opts,
          signal: AbortSignal.timeout(45_000),
          method,
          headers: { ...authorized, 'content-type': 'application/json' },
          ...(body == null ? {} : { body: JSON.stringify(body) }),
        })
        if (optional && response.status === 404) {
          await response.body?.cancel()
          return null
        }
        check(response.ok, `GitHub release request returned HTTP ${response.status}`)
        return response.json()
      },
      async publicRead(path) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await fetch(api + path, {
            ...opts,
            signal: AbortSignal.timeout(45_000),
            headers: apiHeaders,
            credentials: 'omit',
          })
          if (response.ok) return response.json()
          await response.body?.cancel()
          if (response.status !== 404 || attempt === 2) return null
          await new Promise((retry) => setTimeout(retry, 2000))
        }
      },
      async upload(releaseId, asset, path) {
        const where = `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(asset.name)}`
        const response = await fetch(where, {
          ...opts,
          signal: AbortSignal.timeout(300_000),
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
        check(response.status === 201, `GitHub preview upload returned HTTP ${response.status}`)
        await response.body?.cancel()
      },
    })
    console.log(JSON.stringify({ policy, tag: context.tag, sourceSha: context.source, ...receipt }))
    // The protected publication is the qualified Daily: point adea.dev at it.
    await advanceGithubDaily({
      app: 'adea',
      tag: context.tag,
      sourceSha: context.source,
      publishedAt: new Date(context.createdAt).toISOString(),
      assets: prepared.assets,
      store: r2Store(process.env),
      readPublic: publicFeed(),
    })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'GitHub preview verification failed')
    process.exitCode = 1
  }
}
