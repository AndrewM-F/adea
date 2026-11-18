import { describe, expect, test } from 'bun:test'

import { pullLatestMain } from '../shell/src/dev-pull'

const FROM = '1111111111111111111111111111111111111111'
const TO = '2222222222222222222222222222222222222222'

/** A fake command runner that records calls and answers from a table. */
function fakeRun(answers: Record<string, string | { status: number; output: string }> = {}) {
  const calls: string[] = []
  const run = (command: string, args: readonly string[], _cwd: string) => {
    const line = [command, ...args].join(' ')
    calls.push(line)
    // Exact line, then the bare command, then the longest prefix (a range or a
    // pathspec is noise when the test only cares about the command).
    const answer =
      answers[line] ??
      answers[command] ??
      Object.entries(answers)
        .filter(([key]) => line.startsWith(key))
        .toSorted(([left], [right]) => right.length - left.length)[0]?.[1]
    if (answer === undefined) return { status: 0, output: '' }
    if (typeof answer === 'string') return { status: 0, output: answer }
    return answer
  }
  return { run, calls }
}

const managed = { ADEA_DEV_WORKTREE: '1' } as const

describe('desktop dev pull', () => {
  test('a clean worktree fast-forwards and reports the moved range', () => {
    const { run, calls } = fakeRun({
      'git status --porcelain': '',
      'git rev-parse origin/main': `${FROM}\n`,
      'git rev-parse HEAD': `${TO}\n`,
      'git fetch origin main': '',
      'git reset --hard origin/main': `HEAD is now at ${TO.slice(0, 7)} thing\n`,
      'git rev-list --count': '3\n',
      'git diff --name-only': '',
      'bun install --frozen-lockfile': '',
    })

    expect(pullLatestMain({ run, checkout: '/worktree', env: managed })).toEqual({
      ok: true,
      from: FROM,
      to: TO,
      commits: 3,
      installed: false,
      message: 'Updated 1111111..2222222 (3 commits).',
    })
    expect(calls).toContain('git fetch origin main')
    expect(calls).toContain('git reset --hard origin/main')
    expect(calls.some((call) => call.startsWith('bun install'))).toBe(false)
  })

  test('the lockfile decides whether dependencies install', () => {
    const { run, calls } = fakeRun({
      'git rev-parse origin/main': `${FROM}\n`,
      'git rev-parse HEAD': `${TO}\n`,
      'git rev-list --count': '1\n',
      'git diff --name-only': 'bun.lock\n',
      'bun install --frozen-lockfile': '',
    })

    const result = pullLatestMain({ run, checkout: '/worktree', env: managed })
    expect(result).toMatchObject({ ok: true, commits: 1, installed: true })
    expect(calls).toContain('bun install --frozen-lockfile')
  })

  test('an unchanged lockfile installs nothing', () => {
    const { run, calls } = fakeRun({
      'git rev-parse origin/main': `${FROM}\n`,
      'git rev-parse HEAD': `${TO}\n`,
      'git rev-list --count': '2\n',
      'git diff --name-only': '',
    })

    expect(pullLatestMain({ run, checkout: '/worktree', env: managed })).toMatchObject({
      ok: true,
      installed: false,
    })
    expect(calls.some((call) => call.startsWith('bun install'))).toBe(false)
  })

  test('a dirty worktree refuses and nothing moves', () => {
    const { run, calls } = fakeRun({ 'git status --porcelain': ' M apps/web/src/main.tsx\n' })

    expect(pullLatestMain({ run, checkout: '/worktree', env: managed })).toEqual({
      ok: false,
      message: 'The checkout has local changes; commit or discard them first.',
    })
    expect(calls).toEqual(['git status --porcelain'])
  })

  test('a build outside the managed worktree refuses before running git', () => {
    const { run, calls } = fakeRun()

    expect(pullLatestMain({ run, checkout: '/repo', env: {} })).toEqual({
      ok: false,
      message: 'This build is not the managed developer app.',
    })
    expect(calls).toEqual([])
  })
})
