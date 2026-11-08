import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  PIN_PATH,
  checkBuild,
  compareReleases,
  main,
  parseRelease,
} from './live-run-build-check.mjs'

const SHA = 'a'.repeat(64)
const repo = mkdtempSync(join(tmpdir(), 'live-run-build-check-'))

function git(...args: string[]): string {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

function commitPin(pin: unknown, message: string): string {
  const path = join(repo, PIN_PATH)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof pin === 'string' ? pin : JSON.stringify(pin))
  git('add', '-A')
  git('commit', '-q', '-m', message)
  return git('rev-parse', 'HEAD')
}

// main: v8.0.0 pin (tag old-pin), then v9.0.0 (tag good). A side line off the root carries a
// v10 pin (tag side) that is not on main, as a pre-rewrite tag would be.
git('init', '-q', '-b', 'main')
const root = commitPin({ release: 'workspace-v8.0.0', sha256: SHA }, 'old pin')
git('tag', 'old-pin')
commitPin({ release: 'workspace-v9.0.0', sha256: SHA }, 'new pin')
git('tag', 'good')
git('checkout', '-q', '-b', 'side', root)
commitPin({ release: 'workspace-v10.0.0', sha256: SHA }, 'side pin')
git('tag', 'side')
commitPin('not json', 'broken pin')
git('tag', 'broken')
git('checkout', '-q', 'main')

afterAll(() => rmSync(repo, { recursive: true, force: true }))

describe('live-run build check', () => {
  test('parses only workspace-vX.Y.Z releases and orders them numerically', () => {
    expect(parseRelease('workspace-v8.0.0')).toEqual([8, 0, 0])
    expect(parseRelease('workspace-v8.0.0-rc.1')).toBeUndefined()
    expect(parseRelease('v8.0.0')).toBeUndefined()
    expect(compareReleases([7, 10, 0], [7, 9, 9])).toBe(1)
    expect(compareReleases([7, 1, 0], [7, 1, 0])).toBe(0)
  })

  test('a tag on the base branch with a new enough pin passes and reports the pin', () => {
    const result = checkBuild({ repo, tag: 'good', base: 'main' })
    expect(result.problems).toEqual([])
    expect(result.pass).toBe(true)
    expect(result.piHost).toEqual({ release: 'workspace-v9.0.0', sha256: SHA })
  })

  test('a tag cut from another line fails even with a newer pin', () => {
    const result = checkBuild({ repo, tag: 'side', base: 'main' })
    expect(result.pass).toBe(false)
    expect(result.problems.join('\n')).toContain('is not on main')
  })

  test('a pin older than the minimum fails', () => {
    const result = checkBuild({ repo, tag: 'old-pin', base: 'main' })
    expect(result.problems).toEqual([
      'pinned pi-host workspace-v8.0.0 is older than workspace-v9.0.0',
    ])
  })

  test('an expected release from the About panel must match the pin', () => {
    expect(
      checkBuild({ repo, tag: 'good', base: 'main', expectPiHost: 'workspace-v9.0.1' }).problems
    ).toEqual(['pinned pi-host workspace-v9.0.0 is not the expected workspace-v9.0.1'])
  })

  test('an unknown tag and an unreadable pin fail', () => {
    expect(checkBuild({ repo, tag: 'missing', base: 'main' }).problems).toEqual([
      'tag missing does not resolve',
    ])
    expect(checkBuild({ repo, tag: 'broken', base: 'side' }).problems).toContain(
      `${PIN_PATH} at broken is not JSON`
    )
  })

  test('the command line prints one JSON line and exits by the result', () => {
    const out: string[] = []
    const io = {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => out.push(text) },
    }
    expect(main(['good', '--base', 'main', '--repo', repo], io as never)).toBe(0)
    expect(JSON.parse(out[0]!).pass).toBe(true)
    expect(main(['side', '--base', 'main', '--repo', repo], io as never)).toBe(1)
    expect(main([], io as never)).toBe(2)
  })
})
