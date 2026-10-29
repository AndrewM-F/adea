import { expect, test } from 'bun:test'
import {
  buildQualification,
  PLATFORMS,
  installedAssets,
  calendarVersion,
  devTag,
  requiredAssets,
  validateQualification,
  promotionPlan,
} from './release-policy.mjs'

const sha = 'a'.repeat(40)
const tag = 'v2026.10.26'
const assets = requiredAssets(tag).map((name: string, i: number) => ({
  name,
  size: 100 + i,
  digest: `sha256:${'a'.repeat(64)}`,
}))
const qualified = {
  id: 2,
  tag_name: tag,
  draft: false,
  prerelease: true,
  published_at: '2026-10-26T12:23:00Z',
  body: 'adea-channel:daily',
  assets,
}
const identity = { tag, sourceSha: sha, workflowSha: sha, runId: '123', runAttempt: 1 }
const installerReceipts = PLATFORMS.map((platform: string) => ({
  schema: 2,
  ...identity,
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
  assets: assets.filter((asset) => installedAssets(tag, platform).includes(asset.name)),
}))
const receipt = buildQualification(qualified, identity, installerReceipts)
test('calendar daily identity and main-SHA dev identity preserve numeric version grammar', () => {
  expect(calendarVersion('2026-01-02T12:23:00Z')).toBe('2026.1.2')
  expect(devTag('2026-01-02T12:23:00Z', 123)).toBe('v2026.1.2-dev.123')
  expect(() => calendarVersion('junk')).toThrow()
})
test('qualification binds source, exact tag, installer tests and all required asset digests', () => {
  expect(validateQualification(qualified, receipt, sha)).toBe(true)
  expect(() =>
    validateQualification(qualified, { ...receipt, sourceSha: 'b'.repeat(40) }, sha)
  ).toThrow()
  expect(() => validateQualification(qualified, { ...receipt, tag: 'v2026.10.25' }, sha)).toThrow()
  expect(() =>
    validateQualification(qualified, { ...receipt, installerTests: ['macos-arm64'] }, sha)
  ).toThrow()
  expect(() =>
    validateQualification(qualified, { ...receipt, platforms: ['macos-arm64'] }, sha)
  ).toThrow()
})
test('every missing, truncated, duplicated or replaced uploaded asset blocks qualification', () => {
  for (const missing of assets) {
    expect(() =>
      validateQualification(
        { ...qualified, assets: assets.filter((a) => a !== missing) },
        receipt,
        sha
      )
    ).toThrow()
  }
  expect(() =>
    validateQualification({ ...qualified, assets: [...assets, assets[0]] }, receipt, sha)
  ).toThrow()
  expect(() =>
    validateQualification(
      { ...qualified, assets: assets.map((a) => ({ ...a, size: 0 })) },
      receipt,
      sha
    )
  ).toThrow()
  expect(() =>
    validateQualification(
      { ...qualified, assets: assets.map((a) => ({ ...a, digest: `sha256:${'b'.repeat(64)}` })) },
      receipt,
      sha
    )
  ).toThrow()
})
test('96-hour batch promotion selects a daily and cleans all older kinds without deleting', () => {
  const old = { ...qualified, id: 1, tag_name: 'v2026.10.22', published_at: '2026-10-22T12:23:00Z' }
  const dev = {
    ...old,
    id: 3,
    tag_name: 'v2026.10.23-dev.20',
    published_at: '2026-10-23T13:00:00Z',
  }
  const plan = promotionPlan([qualified, old, dev], '2026-10-26T12:53:00Z')
  expect(plan.candidate.tag_name).toBe(tag)
  expect(plan.older.map((r: { id: number }) => r.id).toSorted()).toEqual([1, 3])
  expect(promotionPlan([qualified], '2026-10-26T12:53:00Z')).toBeNull()
})
test('stable marker makes cleanup retryable and never promotes a cleaned old dev', () => {
  const stable = {
    ...qualified,
    prerelease: false,
    body: `adea-channel:daily\n<!-- adea-stable:v1 ${tag} -->`,
  }
  const dev = { ...qualified, id: 3, tag_name: 'v2099.1.1-dev.10', prerelease: false }
  const plan = promotionPlan([stable, dev], '2026-10-26T13:00:00Z')
  expect(plan.candidate.tag_name).toBe(tag)
  expect(plan.older).toHaveLength(0)
})

test('a successful macOS-only workflow never qualifies the all-platform policy', async () => {
  const { validateQualificationRun } = await import('./release-policy.mjs')
  const run = {
    id: 123,
    conclusion: 'success',
    path: '.github/workflows/release-assets.yml',
    repository: { full_name: 'adea-ai/adea' },
    head_sha: sha,
    event: 'workflow_dispatch',
    run_attempt: 1,
  }
  const runProof = { ...receipt, workflowSha: sha, runAttempt: 1 }
  const jobs = PLATFORMS.map((platform: string) => ({
    name: `Installer / ${platform}`,
    conclusion: 'success',
  }))
  expect(validateQualificationRun(run, jobs, runProof, 'adea-ai/adea')).toBe(true)
  expect(() => validateQualificationRun(run, jobs.slice(0, 1), runProof, 'adea-ai/adea')).toThrow(
    'Native installer'
  )
  expect(() =>
    validateQualificationRun(
      run,
      jobs.map((job: any) => ({ ...job, conclusion: 'skipped' })),
      runProof,
      'adea-ai/adea'
    )
  ).toThrow('Native installer')
  expect(() =>
    validateQualificationRun({ ...run, run_attempt: 2 }, jobs, runProof, 'adea-ai/adea')
  ).toThrow('attempt')
})

test('Release Please package drafts cannot bypass the qualified calendar promotion path', async () => {
  const { readFile } = await import('node:fs/promises')
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const config = JSON.parse(await readFile('release-please-config.json', 'utf8'))
  // Check the caller contract as well as the promotion behavior: the upstream
  // reusable workflow otherwise publishes batched drafts, including on dispatch.
  expect(workflow).toMatch(/^      prerelease: true$/m)
  expect(workflow).toMatch(/^      defer-publication: true$/m)
  expect(config.packages['.'].draft).toBe(true)
  expect(config.packages['.']['force-tag-creation']).toBe(true)

  const packageDraft = {
    ...qualified,
    tag_name: 'v1.2.3',
    draft: true,
    assets: [],
    body: '',
  }
  expect(promotionPlan([packageDraft], '2027-01-01T00:00:00Z')).toBeNull()
  expect(() => validateQualification(packageDraft, receipt, sha)).toThrow()
})
