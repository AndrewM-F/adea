import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  buildQualification,
  qualificationAssetName,
  requiredAssets,
  PLATFORMS,
  validateQualification,
} from './release-policy.mjs'
import {
  ensureRelease,
  qualificationFor,
  uploadOnce,
  publishBundle,
  runReleaseCommand,
} from './release-control.mjs'

const tag = 'v2026.10.26'
const sourceSha = 'a'.repeat(40)
const workflowSha = 'b'.repeat(40)
const identity = { tag, sourceSha, workflowSha, runId: '123', runAttempt: 2 }
const payloads = () =>
  requiredAssets(tag).map((name: string) => ({
    name,
    size: 100,
    digest: `sha256:${'c'.repeat(64)}`,
  }))
function installerReceipts(attempt = 2) {
  const assets = payloads()
  return PLATFORMS.map((platform: string) => ({
    schema: 2,
    ...identity,
    runAttempt: attempt,
    platform,
    installed: true,
    launched: true,
    rendererReady: true,
    rendererEvidence: {
      method: 'native-dom-raf-v1',
      guardInstalled: true,
      bootstrapDenied: true,
      offlineObserved: true,
      unexpectedActivity: false,
      origin: 'http://127.0.0.1:33333',
      samples: 2,
      elapsedMs: 3100,
      visible: true,
      readyState: 'complete',
      width: 1280,
      height: 840,
      interactiveElements: 1,
      textLength: 20,
    },
    assets: assets.filter((a: any) => a.name.includes(platform) && !a.name.includes('-update.')),
  }))
}
function release(assets: any[] = payloads()) {
  return {
    id: 1,
    tag_name: tag,
    body: `adea-channel:daily\n\nSource: ${sourceSha}`,
    draft: false,
    prerelease: true,
    published_at: '2026-10-26T12:23:00Z',
    assets,
  }
}
function fakeQualification(receipts: any[], failedAttempts: number[] = []) {
  const data = new Map<string, string>()
  const assets = payloads()
  for (const receipt of receipts) {
    const name = qualificationAssetName(receipt)
    const text = JSON.stringify(receipt)
    data.set(name, text)
    assets.push({
      name,
      size: Buffer.byteLength(text),
      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    })
  }
  const current = release(assets)
  const calls: string[] = []
  const api = (path: string) => {
    calls.push(path)
    if (path.includes('/releases/tags/')) return current
    if (path.includes('/commits/')) return { sha: sourceSha }
    if (path.includes('/compare/')) return { status: 'ahead' }
    if (path.includes('/jobs?'))
      return {
        jobs: PLATFORMS.map((platform: string) => ({
          name: `Installer / ${platform}`,
          conclusion: 'success',
        })),
      }
    const attempt = Number(path.match(/\/attempts\/(\d+)/)?.[1])
    if (attempt)
      return {
        id: 123,
        conclusion: failedAttempts.includes(attempt) ? 'failure' : 'success',
        path: '.github/workflows/release-assets.yml',
        repository: { full_name: 'adea-ai/adea' },
        head_sha: workflowSha,
        event: 'workflow_dispatch',
        run_attempt: attempt,
      }
    throw new Error(path)
  }
  const download = (_tag: string, name: string) => {
    if (!data.has(name)) throw new Error('missing immutable receipt')
    return data.get(name)!
  }
  return { current, api, download, calls }
}
test('each platform binds the bytes actually installed to exact source, workflow, run and attempt', () => {
  const result = buildQualification(release(), identity, installerReceipts())
  expect(validateQualification(release(), result, sourceSha)).toBe(true)
  expect(() => buildQualification(release(), identity, installerReceipts(1))).toThrow('identity')
  for (const field of ['sourceSha', 'workflowSha', 'runId']) {
    const native = installerReceipts().map((r: any) => ({ ...r, [field]: 'wrong' }))
    expect(() => buildQualification(release(), identity, native)).toThrow('identity')
  }
})
test('HTTP liveness without native renderer proof cannot qualify', () => {
  for (const patch of [
    { rendererReady: false },
    { rendererEvidence: undefined },
    { rendererEvidence: {} },
  ]) {
    const native = installerReceipts().map((item) => ({ ...item, ...patch }))
    expect(() => buildQualification(release(), identity, native)).toThrow()
  }
})
test('fresh uploaded asset metadata cannot launder an older installed payload digest', () => {
  const replaced = release(
    payloads().map((asset: any) => ({ ...asset, digest: `sha256:${'d'.repeat(64)}` }))
  )
  expect(() => buildQualification(replaced, identity, installerReceipts())).toThrow(
    'installed artifact'
  )
  const missing = installerReceipts().map((receipt: any) => ({ ...receipt, assets: [] }))
  expect(() => buildQualification(release(), identity, missing)).toThrow('installed artifact')
})
test('failed downstream attempt cannot qualify; a new immutable attempt can repair the same payloads', async () => {
  const firstIdentity = { ...identity, runAttempt: 1 }
  const first = buildQualification(release(), firstIdentity, installerReceipts(1))
  const failed = fakeQualification([first], [1])
  await expect(qualificationFor(failed.current, failed.api, failed.download)).rejects.toThrow(
    'No successful'
  )
  const second = buildQualification(release(), identity, installerReceipts())
  expect(qualificationAssetName(first)).not.toBe(qualificationAssetName(second))
  const repaired = fakeQualification([first, second], [1])
  expect(
    (await qualificationFor(repaired.current, repaired.api, repaired.download)).runAttempt
  ).toBe(2)
  expect(repaired.calls.some((path) => path.endsWith('/attempts/2'))).toBe(true)
})
test('filenames alone and a failed or stale qualification never suppress repair dispatch', async () => {
  const firstIdentity = { ...identity, runAttempt: 1 }
  const first = buildQualification(release(), firstIdentity, installerReceipts(1))
  const stale = fakeQualification([first], [1])
  const input = { kind: 'daily', sha: sourceSha, date: '2026-10-26T12:23:00Z', count: 900 }
  const check = (r: any, api: any) => qualificationFor(r, api, stale.download)
  expect((await ensureRelease(input, stale.api, check)).complete).toBe(false)
  const complete = fakeQualification([buildQualification(release(), identity, installerReceipts())])
  expect(
    (
      await ensureRelease(input, complete.api, (r: any, api: any) =>
        qualificationFor(r, api, complete.download)
      )
    ).complete
  ).toBe(true)
  const noReceipt = fakeQualification([])
  expect(
    (
      await ensureRelease(input, noReceipt.api, (r: any, api: any) =>
        qualificationFor(r, api, noReceipt.download)
      )
    ).complete
  ).toBe(false)
})
test('immutable uploads resume after an interrupted repair and reject different bytes under an existing name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-qualification-fixture-'))
  const state = release([])
  const uploads: string[] = []
  let interrupt = true
  const api = () => state
  const upload = (_tag: string, path: string) => {
    const text = 'receipt bytes'
    uploads.push(basename(path))
    state.assets.push({
      name: basename(path),
      size: Buffer.byteLength(text),
      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    })
    if (interrupt) {
      interrupt = false
      throw new Error('lost response after upload')
    }
  }
  try {
    const path = join(dir, qualificationAssetName(identity))
    writeFileSync(path, 'receipt bytes')
    expect(() => uploadOnce(tag, [path], api, upload)).toThrow('lost response')
    expect(() => uploadOnce(tag, [path], api, upload)).not.toThrow()
    expect(uploads).toHaveLength(1)
    writeFileSync(path, 'different receipt bytes')
    expect(() => uploadOnce(tag, [path], api, upload)).toThrow('Immutable asset conflict')
    expect(uploads).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('same-attempt receipt generation is canonical; legacy and replaced-payload receipts remain incomplete', async () => {
  const first = buildQualification(release(), identity, installerReceipts())
  const reordered = installerReceipts()
    .toReversed()
    .map((receipt: any) => ({
      ...receipt,
      timestamp: 'ignored',
      assets: receipt.assets.toReversed(),
    }))
  expect(JSON.stringify(buildQualification(release(), identity, reordered))).toBe(
    JSON.stringify(first)
  )
  const stale = fakeQualification([first])
  stale.current.assets[0] = { ...stale.current.assets[0], digest: `sha256:${'e'.repeat(64)}` }
  await expect(qualificationFor(stale.current, stale.api, stale.download)).rejects.toThrow(
    'No successful'
  )
  const legacy = fakeQualification([])
  legacy.current.assets.push({
    name: 'qualification.json',
    size: 100,
    digest: `sha256:${'f'.repeat(64)}`,
  })
  expect(
    (
      await ensureRelease(
        { kind: 'daily', sha: sourceSha, date: '2026-10-26T12:23:00Z', count: 900 },
        legacy.api,
        (r: any, api: any) => qualificationFor(r, api, legacy.download)
      )
    ).complete
  ).toBe(false)
})
test('an earlier successful immutable attempt is usable only for its unchanged payloads', async () => {
  const first = buildQualification(release(), { ...identity, runAttempt: 1 }, installerReceipts(1))
  const state = fakeQualification([first])
  expect((await qualificationFor(state.current, state.api, state.download)).runAttempt).toBe(1)
  expect(state.calls.some((path) => path.endsWith('/attempts/1'))).toBe(true)
  expect(state.calls.some((path) => path.endsWith('/actions/runs/123'))).toBe(false)
  const missingAttempt = installerReceipts().map((receipt: any) => ({
    ...receipt,
    runAttempt: undefined,
  }))
  expect(() => buildQualification(release(), identity, missingAttempt)).toThrow('identity')
})

test('publisher writes nothing for server-only or stale native receipts, then resumes an interrupted upload without replacing bytes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-publish-fixture-'))
  const state = release([])
  const effects: string[] = []
  let interrupt = true
  const local = requiredAssets(tag).map((name: string) => {
    const bytes = Buffer.from('fixture ' + name)
    writeFileSync(join(directory, name), bytes)
    return {
      name,
      size: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    }
  })
  const receipts = installerReceipts().map((item: any) => ({
    ...item,
    assets: local.filter(
      (asset) => asset.name.includes(item.platform) && !asset.name.includes('-update.')
    ),
  }))
  const save = (items: any[]) =>
    items.forEach((item) =>
      writeFileSync(
        join(directory, 'installer-test-' + item.platform + '.json'),
        JSON.stringify(item)
      )
    )
  let resolvedSha = sourceSha
  let moveAfterUpload = false
  let moveOnQualification = false
  const api = (_path: string, method = 'GET', body?: any) => {
    if (_path.includes('/commits/')) return { sha: resolvedSha }
    if (_path.includes('/compare/')) return { status: 'ahead' }
    if (method === 'PATCH') {
      effects.push('pointer')
      state.body = body.body
    }
    return state
  }
  const upload = (_tag: string, path: string) => {
    const bytes = readFileSync(path),
      name = basename(path)
    effects.push(name)
    if (moveAfterUpload || (moveOnQualification && name.startsWith('qualification-')))
      resolvedSha = 'e'.repeat(40)
    state.assets.push({
      name,
      size: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    })
    if (interrupt) {
      interrupt = false
      throw new Error('interrupted after upload')
    }
  }
  try {
    save(receipts.map((item) => ({ ...item, rendererReady: false })))
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('identity')
    expect(effects).toHaveLength(0)
    save(receipts.map((item) => ({ ...item, runAttempt: 1 })))
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('identity')
    expect(effects).toHaveLength(0)
    save(receipts)
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('interrupted')
    const first = state.assets[0]
    expect(publishBundle(directory, identity, api, upload).runAttempt).toBe(2)
    expect(state.assets.filter((asset) => asset.name === first.name)).toHaveLength(1)
    expect(effects.filter((value) => value === first.name)).toHaveLength(1)
    expect(state.body).toContain('adea-payload-run:v1 123')
    expect(effects.at(-1)).toBe('latest.json')
    state.assets = []
    state.body = `adea-channel:daily\n\nSource: ${sourceSha}`
    effects.length = 0
    resolvedSha = 'e'.repeat(40)
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('tag moved')
    expect(effects).toHaveLength(0)
    resolvedSha = sourceSha
    moveAfterUpload = true
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('tag moved')
    expect(effects).not.toContain('latest.json')
    state.assets = []
    effects.length = 0
    resolvedSha = sourceSha
    moveAfterUpload = false
    moveOnQualification = true
    expect(() => publishBundle(directory, identity, api, upload)).toThrow('tag moved')
    expect(effects).toContain(qualificationAssetName(identity))
    expect(effects).not.toContain('latest.json')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
test('incomplete public uploads rerun the original trusted producer and suppress a duplicate while it is active', async () => {
  const state = release([])
  state.body += '\n<!-- adea-payload-run:v1 123 ' + tag + ' ' + sourceSha + ' -->'
  let status = 'completed'
  const api = (path: string) => {
    if (path.includes('/releases/tags/')) return state
    if (path.includes('/commits/')) return { sha: sourceSha }
    if (path.includes('/compare/')) return { status: 'ahead' }
    if (path.endsWith('/actions/runs/123'))
      return {
        id: 123,
        head_sha: workflowSha,
        repository: { full_name: 'adea-ai/adea' },
        path: '.github/workflows/release-assets.yml',
        event: 'workflow_dispatch',
        status,
      }
    throw new Error(path)
  }
  const input = { kind: 'daily', sha: sourceSha, date: '2026-10-26T12:23:00Z', count: 900 }
  const incomplete = async () => {
    throw new Error('incomplete ' + status)
  }
  expect((await ensureRelease(input, api, incomplete)).repairRunId).toBe('123')
  status = 'in_progress'
  const result = await ensureRelease(input, api, incomplete)
  expect(result.pending).toBe(true)
  expect(result.repairRunId).toBeUndefined()
})

test('qualification command binds current receipt files and uploads immutable proof', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-command-qualify-'))
  const state = release()
  const uploads: string[] = []
  const api = () => state
  const upload = (_tag: string, path: string) => uploads.push(basename(path))
  const env = {
    GITHUB_ACTIONS: 'true',
    RELEASE_TAG: tag,
    SOURCE_SHA: sourceSha,
    WORKFLOW_SHA: workflowSha,
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
  }
  try {
    for (const item of installerReceipts())
      writeFileSync(
        join(directory, 'installer-test-' + item.platform + '.json'),
        JSON.stringify(item)
      )
    await runReleaseCommand({ env, argv: ['node', 'tool', 'qualify', directory], api, upload })
    expect(uploads).toEqual([qualificationAssetName(identity)])
    expect(JSON.parse(readFileSync(join(directory, uploads[0]), 'utf8')).runAttempt).toBe(2)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
