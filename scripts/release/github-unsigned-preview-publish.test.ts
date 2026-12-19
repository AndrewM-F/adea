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
    exts.map((ext) => {
      const name = `Adea-${tag}-${platform}${ext}`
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

test('rehashes bytes, signs five real Framework descriptors, and never writes an untrusted release', async () => {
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
    assert.equal(prepared.assets.length, 18)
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
        .filter((file) => !file.name.endsWith('.zst'))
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
    for (const file of prepared.assets.filter((asset) => /^daily-.*\.json$/.test(asset.name))) {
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
    assert.equal(result.assets.length, 18)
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
