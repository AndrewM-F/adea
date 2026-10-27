import { expect, test } from 'bun:test'
import { ensureRelease, promote, runReleaseCommand } from './release-control.mjs'
import { requiredAssets } from './release-policy.mjs'
const sha = 'a'.repeat(40)
const qualify = async () => true
function fake(initial: any[] = []) {
  const releases = structuredClone(initial)
  const writes: any[] = []
  let latest = initial.find((r) => !r.prerelease)?.tag_name
  const api = (path: string, method = 'GET', body?: any): any => {
    if (method === 'POST') {
      writes.push(body)
      const release = { ...body, id: releases.length + 1, assets: [], draft: false }
      releases.push(release)
      return release
    }
    if (method === 'PATCH') {
      writes.push({ path, ...body })
      const release = releases.find((r) => path.endsWith('/' + r.id))
      Object.assign(release, body)
      if (body.make_latest === 'true') latest = release.tag_name
      return release
    }
    if (path.includes('/commits/')) return { sha }
    if (path.includes('/releases/tags/'))
      return releases.find((r) => path.endsWith('/' + r.tag_name)) ?? null
    if (path.includes('/releases?')) return releases
    throw new Error(path)
  }
  return {
    api,
    writes,
    releases,
    get latest() {
      return latest
    },
  }
}
test('main-event duplicates and reruns reuse exactly one dev tag and never replace its source', async () => {
  const state = fake()
  const input = { kind: 'dev', sha, date: '2026-10-26T12:00:00Z', count: 900 }
  const first = await ensureRelease(input, state.api)
  expect(await ensureRelease(input, state.api)).toEqual(first)
  expect(state.writes).toHaveLength(1)
  await expect(ensureRelease({ ...input, sha: 'b'.repeat(40) }, state.api)).rejects.toThrow(
    'target mismatch'
  )
})
test('daily rerun after main moves keeps the first source for its UTC day', async () => {
  const state = fake()
  const input = { kind: 'daily', sha, date: '2026-10-26T12:23:00Z', count: 900 }
  const first = await ensureRelease(input, state.api)
  expect((await ensureRelease({ ...input, sha: 'b'.repeat(40) }, state.api)).sourceSha).toBe(
    first.sourceSha
  )
  expect(state.writes).toHaveLength(1)
})
test('promotion and cleanup are idempotent, include older dev and preserve selected Latest', async () => {
  const old = {
    id: 1,
    tag_name: 'v2026.10.22',
    published_at: '2026-10-22T12:23:00Z',
    prerelease: true,
    draft: false,
    body: 'adea-channel:daily',
  }
  const dev = {
    ...old,
    id: 2,
    tag_name: 'v2026.10.23-dev.99',
    published_at: '2026-10-23T12:23:00Z',
  }
  const tip = { ...old, id: 3, tag_name: 'v2026.10.26', published_at: '2026-10-26T12:23:00Z' }
  const state = fake([old, dev, tip])
  const input = { now: '2026-10-26T12:53:00Z', held: false, qualify, api: state.api }
  await promote(input)
  const bodies = state.releases.map((r) => r.body)
  await promote(input)
  expect(state.releases.every((r) => !r.prerelease)).toBe(true)
  expect(state.latest).toBe(tip.tag_name)
  expect(state.releases.map((r) => r.body)).toEqual(bodies)
  expect(state.writes.filter((w) => w.path?.endsWith('/2'))).toHaveLength(1)
  expect(state.writes.every((w) => !('draft' in w))).toBe(true)
})
test('failed qualification and a repository hold produce no metadata writes', async () => {
  const daily = {
    id: 1,
    tag_name: 'v2026.10.22',
    published_at: '2026-10-22T12:23:00Z',
    prerelease: true,
    draft: false,
    body: 'adea-channel:daily',
    assets: requiredAssets('v2026.10.22'),
  }
  const state = fake([daily])
  const input = {
    now: '2026-10-26T12:53:00Z',
    held: false,
    qualify: async () => {
      throw new Error('macOS only')
    },
    api: state.api,
  }
  expect((await promote(input)).status).toBe('unqualified')
  expect((await promote({ ...input, held: true })).status).toBe('held')
  expect(state.writes).toHaveLength(0)
})

test('interrupted cleanup resumes with the same stable marker and selected Latest', async () => {
  const old = {
    id: 1,
    tag_name: 'v2026.10.22-dev.8',
    published_at: '2026-10-22T12:23:00Z',
    prerelease: true,
    draft: false,
    body: 'adea-channel:dev',
  }
  const first = { ...old, id: 2, tag_name: 'v2026.10.22', body: 'adea-channel:daily' }
  const tip = { ...first, id: 3, tag_name: 'v2026.10.26', published_at: '2026-10-26T12:23:00Z' }
  const state = fake([old, first, tip])
  const api = (path: string, method = 'GET', body?: any) => {
    if (method === 'PATCH' && path.endsWith('/1')) throw new Error('network interruption')
    return state.api(path, method, body)
  }
  const input = { now: '2026-10-26T12:53:00Z', held: false, qualify, api }
  await expect(promote(input)).rejects.toThrow('network interruption')
  expect(state.latest).toBe(tip.tag_name)
  const marker = state.releases.find((r) => r.id === 3).body
  await promote({ ...input, api: state.api })
  expect(state.latest).toBe(tip.tag_name)
  expect(state.releases.find((r) => r.id === 3).body).toBe(marker)
  expect(state.releases.every((r) => !r.prerelease)).toBe(true)
})

test('same-second cleanup uses release IDs and preserves selected Latest, newer releases and drafts', async () => {
  const stable = {
    id: 10,
    tag_name: 'v2026.10.26',
    published_at: '2026-10-26T12:23:00Z',
    draft: false,
    prerelease: false,
    body: 'adea-channel:daily\n<!-- adea-stable:v1 v2026.10.26 -->',
  }
  const sameSecondOlder = {
    ...stable,
    id: 9,
    tag_name: 'v2026.10.26-dev.9',
    prerelease: true,
    body: 'adea-channel:dev',
  }
  const sameSecondNewer = { ...sameSecondOlder, id: 11, tag_name: 'v2026.10.26-dev.11' }
  const olderTime = {
    ...sameSecondOlder,
    id: 100,
    tag_name: 'v2026.10.25-dev.100',
    published_at: '2026-10-25T12:23:00Z',
  }
  const newerTime = {
    ...sameSecondOlder,
    id: 1,
    tag_name: 'v2026.10.27-dev.1',
    published_at: '2026-10-27T12:23:00Z',
  }
  const draft = { ...sameSecondOlder, id: 8, tag_name: 'v2026.10.26-dev.8', draft: true }
  const state = fake([stable, sameSecondOlder, sameSecondNewer, olderTime, newerTime, draft])
  await promote({ now: '2026-10-26T13:00:00Z', held: false, qualify, api: state.api })
  expect(
    state.releases
      .filter((r) => !r.prerelease)
      .map((r) => r.id)
      .toSorted()
  ).toEqual([10, 100, 9].toSorted())
  expect(state.releases.find((r) => r.id === 8).draft).toBe(true)
  expect(state.latest).toBe(stable.tag_name)
  expect(
    state.writes.filter(
      (w) => w.path?.endsWith('/11') || w.path?.endsWith('/1') || w.path?.endsWith('/8')
    )
  ).toHaveLength(0)
})

test('release command refuses non-CI and dispatches a missing dev artifact once', async () => {
  await expect(
    runReleaseCommand({ env: {}, argv: ['node', 'tool', 'cut', 'dev'] })
  ).rejects.toThrow('only in GitHub Actions')
  const state = fake()
  const calls: any[] = []
  const exec = (command: string, args: string[]) => {
    calls.push([command, args])
    if (command === 'git') return args[0] === 'rev-list' ? '900' : '2026-10-26T12:00:00Z'
    return ''
  }
  const env = { GITHUB_ACTIONS: 'true', SOURCE_SHA: sha }
  const missing = async () => {
    throw new Error('missing ' + state.releases.length)
  }
  await runReleaseCommand({
    env,
    argv: ['node', 'tool', 'cut', 'dev'],
    exec,
    api: state.api,
    qualify: missing,
  })
  expect(calls.some(([cmd, args]) => cmd === 'gh' && args.includes('release-assets.yml'))).toBe(
    true
  )
  calls.length = 0
  await runReleaseCommand({
    env,
    argv: ['node', 'tool', 'cut', 'dev'],
    exec,
    api: state.api,
    qualify,
  })
  expect(calls.some(([cmd]) => cmd === 'gh')).toBe(false)
  await expect(
    runReleaseCommand({ env, argv: ['node', 'tool', 'cut', 'bad'], exec, api: state.api })
  ).rejects.toThrow('Expected daily or dev')
  await expect(runReleaseCommand({ env, argv: ['node', 'tool', 'bad'] })).rejects.toThrow(
    'Expected cut'
  )
  await runReleaseCommand({
    env: { ...env, STABLE_PROMOTION_HELD: 'true' },
    argv: ['node', 'tool', 'promote'],
    api: state.api,
    qualify,
  })
})
