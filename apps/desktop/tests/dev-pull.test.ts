import { describe, expect, test } from 'bun:test'

import { devPullStatus, devPullStatusAsync, pullLatestMain } from '../shell/src/dev-pull'

// The behaviour (fast-forward, refusal for local commits, divergence, primary checkout) is
// covered against real temporary repositories in main-worktree.test.ts. These two drive the one
// decision that needs no git: whether the lockfile moved, which decides the dependency install.
const FROM = '1111111111111111111111111111111111111111'
const TO = '2222222222222222222222222222222222222222'

/** Answers each expected call in order, so `rev-parse HEAD` can differ before and after. */
function scriptedRun(steps: readonly (readonly [string, { status: number; output: string }])[]) {
  const queue = steps.map(([line, answer]) => ({ line, answer }))
  const calls: string[] = []
  const run = (command: string, args: readonly string[], _cwd: string) => {
    const line = [command, ...args].join(' ')
    calls.push(line)
    const index = queue.findIndex((step) => line.startsWith(step.line))
    if (index < 0) return { status: 0, output: '' }
    const [step] = queue.splice(index, 1)
    return step.answer
  }
  return { run, calls }
}

const ok = (output = '') => ({ status: 0, output })
const base = [
  ['git rev-parse --absolute-git-dir', ok('/repo/.git/worktrees/adea-dev\n')],
  ['git rev-parse --path-format=absolute --git-common-dir', ok('/repo/.git\n')],
  ['git status --porcelain', ok('')],
  ['git fetch origin main', ok('')],
  ['git merge-base --is-ancestor HEAD origin/main', ok('')],
  ['git rev-parse HEAD', ok(`${FROM}\n`)],
  ['git merge --ff-only origin/main', ok('')],
  ['git rev-parse HEAD', ok(`${TO}\n`)],
  ['git rev-list --count', ok('2\n')],
] as const

describe('desktop dev pull', () => {
  const managed = { ADEA_DEV_WORKTREE: '1' } as const

  test('a lockfile change installs dependencies, then reports the range', () => {
    const { run, calls } = scriptedRun([
      ...base,
      ['git diff --name-only', ok('bun.lock\n')],
      ['bun install --frozen-lockfile', ok('')],
    ])
    expect(pullLatestMain({ run, checkout: '/worktree', env: managed })).toEqual({
      ok: true,
      from: FROM,
      to: TO,
      commits: 2,
      installed: true,
      message: 'Updated 1111111..2222222 (2 commits).',
    })
    expect(calls).toContain('git merge --ff-only origin/main')
    expect(calls.some((call) => call.includes('reset --hard'))).toBe(false)
    expect(calls).toContain('bun install --frozen-lockfile')
  })

  test('an unchanged lockfile installs nothing', () => {
    const { run, calls } = scriptedRun([...base, ['git diff --name-only', ok('')]])
    const result = pullLatestMain({ run, checkout: '/worktree', env: managed })
    expect(result).toMatchObject({ ok: true, installed: false })
    expect(calls.some((call) => call.startsWith('bun install'))).toBe(false)
  })

  test('a failed install is reported, not swallowed', () => {
    const { run } = scriptedRun([
      ...base,
      ['git diff --name-only', ok('bun.lock\n')],
      ['bun install --frozen-lockfile', { status: 1, output: 'boom\n' }],
    ])
    expect(pullLatestMain({ run, checkout: '/worktree', env: managed })).toMatchObject({
      ok: false,
      message: 'Dependencies failed to install: boom',
    })
  })
})

describe('desktop dev pull status', () => {
  const managed = { ADEA_DEV_WORKTREE: '1' } as const

  test('counts the commits origin/main is ahead, without moving the checkout', () => {
    const { run, calls } = scriptedRun([
      ['git fetch origin main', ok('')],
      ['git rev-list --count HEAD..origin/main', ok('3\n')],
    ])
    expect(devPullStatus({ run, checkout: '/worktree', env: managed })).toEqual({ behind: 3 })
    expect(calls.some((line) => line.includes('merge') || line.includes('reset'))).toBe(false)
  })

  test('answers with no count outside the managed worktree or when the fetch fails', () => {
    const { run } = scriptedRun([])
    expect(devPullStatus({ run, checkout: '/worktree', env: {} }).behind).toBeUndefined()
    const failing = scriptedRun([['git fetch origin main', { status: 1, output: 'offline\n' }]])
    expect(
      devPullStatus({ run: failing.run, checkout: '/worktree', env: managed }).behind
    ).toBeUndefined()
  })

  // Dec 11: Adea (Dev) polls this for its updates badge, so it must not block the shell.
  test('the polled check gives the same answers without blocking', async () => {
    const counting = scriptedRun([
      ['git fetch origin main', ok('')],
      ['git rev-list --count HEAD..origin/main', ok('4\n')],
    ])
    const run = async (command: string, args: readonly string[], cwd: string) =>
      counting.run(command, args, cwd)
    expect(await devPullStatusAsync({ run, checkout: '/worktree', env: managed })).toEqual({
      behind: 4,
    })
    const failing = scriptedRun([['git fetch origin main', { status: 1, output: 'offline\n' }]])
    const failingRun = async (command: string, args: readonly string[], cwd: string) =>
      failing.run(command, args, cwd)
    expect(
      (await devPullStatusAsync({ run: failingRun, checkout: '/worktree', env: managed })).behind
    ).toBeUndefined()
    expect(failing.calls.some((line) => line.includes('rev-list'))).toBe(false)
  })
})
