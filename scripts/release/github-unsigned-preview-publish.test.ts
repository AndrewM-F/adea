import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as signer from '@adea-ai/app-framework/signed-release'
import {
  authorizePreview,
  publishPreview,
  stagePreview,
  type PreviewAsset,
  type PublishPorts,
} from './github-unsigned-preview-publish.ts'
import { runHostEffect } from '../tooling/host-effect.ts'
import {
  gitlabEvidenceHeaders,
  publicationReceipt,
  readPublicationEvidenceEffect,
} from './production-publication-receipt.ts'

const tag = 'v0.152.0'
const source = 'a'.repeat(40)
const env = {
  GITLAB_CI: 'true',
  CI_PROJECT_ID: '88672280',
  CI_COMMIT_REF_PROTECTED: 'true',
  CI_JOB_NAME: 'desktop-github-publish',
  CI_COMMIT_TAG: tag,
  CI_COMMIT_SHA: source,
  CI_PIPELINE_ID: '1003',
  CI_PIPELINE_CREATED_AT: '2026-12-12T08:45:01Z',
}
const admission = {
  schema: 'adea/hosted-desktop-admission/v1',
  app: 'adea',
  projectId: 88672280,
  tag,
  sourceSha: source,
  pipelineId: 1003,
  jobId: 2003,
  qualificationPipelineId: 3030,
  qualification: 'passed',
  releasePolicy: 'github-unsigned-preview',
}
const platforms = {
  'linux-x64': ['.AppImage', '.deb', '.tar.zst'],
  'linux-arm64': ['.AppImage', '.deb', '.tar.zst'],
  'macos-arm64': ['.dmg', '.app.tar.zst'],
  'macos-x64': ['.dmg', '.app.tar.zst'],
  'windows-x64': ['-Setup.exe', '.tar.zst'],
}
const cliArchive = (platform: string): string => `adea-cli-${tag}-${platform}.tar.gz`
const assetBody = (name: string): Buffer => Buffer.from('fixture bytes for ' + name)
const fixture = {
  schema: 'adea/hosted-desktop-intake/v1',
  app: 'adea',
  sourceSha: source,
  tag,
  gitlabPipelineId: 1003,
  gitlabAdmissionJobId: 2003,
  githubRunId: 3003,
  githubRunAttempt: 1,
  releaseAuthorized: false,
  artifacts: Object.fromEntries(
    Object.keys(platforms).map((platform, i) => [
      platform,
      { id: i + 1, jobId: i + 20, size: 20, digest: 'sha256:' + 'b'.repeat(64) },
    ])
  ),
  assets: Object.entries(platforms).flatMap(([platform, exts]) =>
    [...exts.map((ext) => `Adea-${tag}-${platform}${ext}`), cliArchive(platform)].map((name) => {
      const bytes = assetBody(name)
      return { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
  ),
}

test('rejects missing exact protected admission, incomplete matrix, other jobs and any expiry', () => {
  assert.equal(authorizePreview(env, admission, fixture).updates.size, 5)
  for (const proof of [
    { ...admission, previewExpiresAt: '2026-12-11T22:00:00Z' },
    { ...admission, releasePolicy: 'stable' },
  ])
    assert.throws(() => authorizePreview(env, proof, fixture), /unsigned-preview admission/)
  for (const partial of [
    { ...fixture, gitlabAdmissionJobId: 99 },
    { ...fixture, releaseAuthorized: true },
    { ...fixture, assets: fixture.assets.slice(1) },
    { ...fixture, assets: [...fixture.assets, { ...fixture.assets[0], name: 'not-a-build' }] },
    { ...fixture, assets: [...fixture.assets, { ...fixture.assets[0], name: 'pi-host-pin.json' }] },
  ])
    assert.throws(() => authorizePreview(env, admission, partial))
  assert.throws(() =>
    authorizePreview({ ...env, CI_JOB_NAME: 'desktop-github-intake' }, admission, fixture)
  )
  assert.throws(() => authorizePreview(env, { ...admission, qualification: 'skipped' }, fixture))
  assert.throws(
    () => authorizePreview({ ...env, CI_PIPELINE_CREATED_AT: 'not-a-time' }, admission, fixture),
    /creation time/
  )
})

test('accepts the first or the second hosted attempt and no other', () => {
  for (const githubRunAttempt of [1, 2])
    assert.equal(
      authorizePreview(env, admission, { ...fixture, githubRunAttempt }).intake.githubRunAttempt,
      githubRunAttempt
    )
  for (const githubRunAttempt of [0, 3, '2', undefined])
    assert.throws(
      () => authorizePreview(env, admission, { ...fixture, githubRunAttempt }),
      /transport intake is missing/
    )
})

test('rehashes bytes, signs the desktop and CLI Framework descriptors, and never writes an untrusted release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-signer-'))
  try {
    const stage = join(root, 'stage')
    const out = join(root, 'signed')
    await Promise.all([mkdir(stage), mkdir(out)])
    await writeFile(join(stage, 'hosted-intake.json'), JSON.stringify(fixture))
    for (const { name } of fixture.assets) await writeFile(join(stage, name), assetBody(name))
    const context = authorizePreview(env, admission, fixture)
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
    const wrong = generateKeyPairSync('ed25519').privateKey
    const config = {
      appId: 'dev.adea.desktop',
      repository: 'adea-ai/adea',
      releaseFeed: { base: 'https://adea.dev/releases/', app: 'adea' },
      commandArtifacts: { cli: { appId: 'dev.adea.cli' } },
      releaseSigningKeys: { 'fixture-updater': pub },
    }
    const unwanted = join(stage, fixture.assets[0].name)
    await writeFile(unwanted, 'x'.repeat(fixture.assets[0].size))
    await assert.rejects(
      stagePreview(context, stage, out, signer, config, privateKey),
      /changed after intake/
    )
    await writeFile(unwanted, assetBody(fixture.assets[0].name))
    await assert.rejects(stagePreview(context, stage, out, signer, config, wrong), /not trusted/)
    const prepared = await stagePreview(context, stage, out, signer, config, privateKey)
    assert.equal(prepared.assets.length, 29)
    const pin = await readFile(
      new URL('../../apps/desktop/shell/src/pi-device/pi-host-pin.json', import.meta.url)
    )
    assert.deepEqual(await readFile(join(out, 'pi-host-pin.json')), pin)
    assert.deepEqual(
      prepared.assets.filter(({ name }) => name === 'pi-host-pin.json'),
      [
        {
          name: 'pi-host-pin.json',
          size: pin.length,
          sha256: createHash('sha256').update(pin).digest('hex'),
        },
      ]
    )
    const receiptName = `Adea-${tag}-installer-receipt.json`
    const receiptBytes = await readFile(join(out, receiptName))
    const receipt = JSON.parse(receiptBytes.toString('utf8'))
    assert.deepEqual(receipt, {
      schema: 'adea/github-installer-receipt/v1',
      app: 'adea',
      repository: 'AndrewM-F/adea',
      tag,
      sourceSha: source,
      channel: 'daily',
      pipelineId: 1003,
      publishedAt: '2026-12-12T08:45:01.000Z',
      assets: fixture.assets
        .filter((file) => !/\.(?:zst|gz)$/.test(file.name))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    })
    assert.equal(receipt.assets.length, 7)
    assert.deepEqual(
      prepared.assets.find((asset) => asset.name === receiptName),
      {
        name: receiptName,
        size: receiptBytes.length,
        sha256: createHash('sha256').update(receiptBytes).digest('hex'),
      }
    )
    // The updater of an installed CLI trusts only its own identity.
    const keys = new Map([['fixture-updater', pub]])
    for (const platform of Object.keys(platforms)) {
      const cli = JSON.parse(await readFile(join(out, `cli-daily-${platform}.json`), 'utf8'))
      assert.equal(cli.descriptor.appId, 'dev.adea.cli')
      assert.equal(cli.descriptor.asset.name, cliArchive(platform))
    }
    const linuxCli = JSON.parse(await readFile(join(out, 'cli-daily-linux-x64.json'), 'utf8'))
    const trust = {
      appId: 'dev.adea.cli',
      repository: 'adea-ai/adea',
      channel: 'daily' as const,
      platform: 'linux' as const,
      arch: 'x64' as const,
      feed: 'https://adea.dev/releases/adea/',
      keys,
    }
    assert.equal(signer.verifyReleaseDescriptor(linuxCli, trust).ok, true)
    assert.equal(
      signer.verifyReleaseDescriptor(linuxCli, { ...trust, appId: 'dev.adea.desktop' }).ok,
      false
    )
    const descriptors = prepared.assets.filter((asset) =>
      /^(?:cli-)?daily-.*\.json$/.test(asset.name)
    )
    assert.equal(descriptors.length, 10)
    for (const file of descriptors) {
      const doc = JSON.parse(await readFile(join(out, file.name), 'utf8'))
      assert(doc.descriptor.asset.url.startsWith('https://adea.dev/releases/adea/' + tag + '/'))
      assert.equal(doc.descriptor.sourceSha, source)
      assert.equal(doc.descriptor.channel, 'daily')
    }
    type Row = Record<string, unknown> & { body?: string }
    type Payload = { name?: unknown; draft?: unknown; prerelease?: unknown; make_latest?: unknown }
    const remote = new Map<string, PreviewAsset & { id: number; state: string; digest: string }>()
    const writes: [string, string, Payload][] = []
    // Assigned inside the fake GitHub port, so it is not narrowed to null here.
    let release = null as Row | null
    let replaceId = false
    let publishedAt: string | undefined = '2026-12-12T08:52:30Z'
    const opts: PublishPorts = {
      context,
      prepared,
      active: () => {},
      async gh(method, path, body) {
        if (method !== 'GET') writes.push([method, path, body as Payload])
        if (path === `/commits/${tag}`) return { sha: source }
        if (path === `/git/ref/tags/${tag}`)
          return { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: source } }
        if (path === `/releases/tags/${tag}`) return release
        if (path === '/releases?per_page=100&page=1') return []
        if (path === '/releases' && method === 'POST')
          return (release = { ...(body as Row), id: 55 })
        if (path === '/releases/55/assets?per_page=100') return [...remote.values()]
        if (path === '/releases/55' && method === 'PATCH')
          return (release = { ...release, ...(body as Row) })
        assert.fail('unexpected GitHub call')
      },
      async upload(releaseId, asset) {
        assert.equal(releaseId, 55)
        remote.set(asset.name, {
          ...asset,
          id: remote.size + 1,
          state: 'uploaded',
          digest: 'sha256:' + asset.sha256,
        })
      },
      async publicRead() {
        const assets = [...remote.values()]
        if (replaceId) assets[0] = { ...assets[0], id: 500 }
        return { ...release, assets, published_at: publishedAt }
      },
    }
    const result = await publishPreview(opts)
    assert.equal(result.releaseId, 55)
    assert.deepEqual(
      writes.map(([, , payload]) => payload.name),
      [tag, tag]
    )
    assert.equal(release?.name, tag)
    assert.equal(result.publishedAt, publishedAt)
    assert.equal(result.assets.length, 29)
    assert(release?.body?.split('\n').includes(`<!-- adea-gitlab-installer-mirror:${source} -->`))
    assert.deepEqual(
      writes.map(([method, _path, payload]) => [
        method,
        payload.draft,
        payload.prerelease,
        payload.make_latest,
      ]),
      [
        ['POST', true, true, 'false'],
        ['PATCH', false, true, 'false'],
      ]
    )
    const retry = await publishPreview(opts)
    assert.equal(retry.publishedAt, publishedAt)
    assert.equal(writes.length, 2)
    for (const invalid of [undefined, 'invalid', '2026-02-30T08:52:30Z']) {
      publishedAt = invalid
      await assert.rejects(publishPreview(opts), /Invalid GitHub publication timestamp/)
    }
    publishedAt = '2026-12-12T08:52:30Z'
    replaceId = true
    await assert.rejects(publishPreview(opts), /visible without/)
    assert.equal(writes.length, 2)
    release = { ...release, prerelease: false }
    await assert.rejects(publishPreview(opts), /Stable or foreign/)
    assert.equal(writes.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const receipt = (githubRunAttempt: number, reported: number) => {
  const context = authorizePreview(env, admission, { ...fixture, githubRunAttempt })
  const publishedAt = '2026-01-01T00:00:00Z'
  const { assets } = context.intake
  return publicationReceipt({
    context,
    admissionJob: 1,
    coordinator: 2,
    coordinatorJob: 3,
    publisherJob: 4,
    publishedAssets: assets,
    daily: async () => ({ tag, channel: 'daily', publishedAt, assets }),
    github: async (path) =>
      path.includes('/actions/runs/')
        ? {
            id: fixture.githubRunId,
            head_sha: source,
            run_attempt: reported,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
            path: '.github/workflows/desktop-release.yml',
          }
        : path.includes('/commits/')
          ? { sha: source }
          : {
              id: 5,
              tag_name: tag,
              draft: false,
              published_at: publishedAt,
              assets: assets.map(({ name, size, sha256 }) => ({
                name,
                size,
                state: 'uploaded',
                digest: `sha256:${sha256}`,
                browser_download_url: `https://github.com/AndrewM-F/adea/releases/download/${tag}/${name}`,
              })),
            },
  })
}

test('the publication receipt names the exact attempt that the public run reports', async () => {
  for (const attempt of [1, 2])
    assert.equal((await receipt(attempt, attempt)).githubRunAttempt, attempt)
  await assert.rejects(receipt(1, 2), /Hosted build readback refused/)
  await assert.rejects(receipt(2, 3), /Hosted build readback refused/)
})

test('receipt readback reports only a fixed stage and category on refusal', async () => {
  const privateText = 'never-print-this'
  const read = (dispatch: () => Promise<Response>) =>
    runHostEffect(
      readPublicationEvidenceEffect(
        'https://example.invalid/' + privateText,
        { example: privateText },
        dispatch,
        'admission-artifact'
      )
    )
  const failures: [string, () => Promise<Response>][] = [
    [
      'transport',
      async () => {
        throw new Error(privateText)
      },
    ],
    ['http-4xx', async () => new Response(privateText, { status: 403 })],
    ['http-5xx', async () => new Response(privateText, { status: 503 })],
    ['http-other', async () => new Response(null, { status: 302 })],
    ['missing-body', async () => new Response(null)],
    ['pagination', async () => new Response('{}', { headers: { 'x-next-page': privateText } })],
    ['pagination', async () => new Response('{}', { headers: { link: '<hidden>; rel="next"' } })],
    ['oversized', async () => new Response(' '.repeat(1_000_000) + '0')],
    ['invalid-json', async () => new Response(privateText)],
    [
      'body-read',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(privateText))
            },
          })
        ),
    ],
  ]
  for (const [category, dispatch] of failures) {
    await assert.rejects(read(dispatch), {
      message: `Publication evidence readback failed (admission-artifact, ${category})`,
    })
  }
  assert.deepEqual(await read(async () => new Response('{"ok":true}')), {
    ok: true,
  })
})

test('coordinator evidence uses its own read-only token and Adea evidence never does', () => {
  const admissionOnly = {
    DESKTOP_GITLAB_ADMISSION_READ_TOKEN: 'admission',
    CI_JOB_TOKEN: 'job',
  }
  const both = { ...admissionOnly, GITLAB_EVIDENCE_TOKEN: 'coordinator' }
  const adea = '/projects/88672280/pipelines/1003'
  for (const path of ['/projects/88944716', '/projects/88944716/pipelines/3030/jobs?per_page=100'])
    assert.deepEqual(gitlabEvidenceHeaders(path, both), {
      'PRIVATE-TOKEN': 'coordinator',
    })
  for (const path of [adea, '/projects/889447160'])
    assert.deepEqual(gitlabEvidenceHeaders(path, both), {
      'PRIVATE-TOKEN': 'admission',
    })
  assert.deepEqual(gitlabEvidenceHeaders('/projects/88944716', admissionOnly), {
    'PRIVATE-TOKEN': 'admission',
  })
  assert.deepEqual(gitlabEvidenceHeaders(adea, { CI_JOB_TOKEN: 'job' }), {
    'JOB-TOKEN': 'job',
  })
  assert.throws(() => gitlabEvidenceHeaders(adea, {}), /Missing GitLab evidence credentials/)
})
