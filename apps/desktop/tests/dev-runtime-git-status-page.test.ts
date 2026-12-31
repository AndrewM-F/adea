// Status pages are cut from one porcelain v2 listing in porcelain v1 order. Normal listings are
// already in v1 order, so a page parses only the records it returns instead of materializing (and
// sorting) every changed file; unmerged listings still fall back to the full ordered parse.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type { DevCommand, FileIdentity, GitStatus } from '../../../packages/types/src/dev-runtime'
import {
  parsePorcelainV2Z,
  parsePorcelainV2ZPage,
  parsePorcelainZ,
  registerGitRuntime,
} from '../shell/src/dev-runtime/git/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { git, initRepo, scope } from './worktree-fixtures'

const WORKTREE_ID = 'wt-git-status-page'

function cursorOf(offset: number): string {
  return Buffer.from(String(offset)).toString('base64url')
}

function openHost(checkout: string) {
  const handlers = new Map<string, (command: DevCommand) => unknown>()
  const identity = { ...directoryIdentity(checkout).identity } as FileIdentity
  const registered = registerGitRuntime({
    authority: {
      registerCommandProvider: (operation: string, handler: (command: DevCommand) => unknown) =>
        handlers.set(operation, handler),
    } as never,
    scope,
    resolveWorktree: () => ({
      canonicalRoot: checkout,
      rootIdentity: identity,
      generation: 1,
      lifecycle: 'ready',
    }),
    watcher: { openWatcher: () => ({ close: () => {} }) as never },
  })
  const call = async <T>(operation: string, body: Record<string, unknown>) =>
    (await handlers.get(operation)!({
      operation,
      scope,
      resource: { kind: 'worktree', id: WORKTREE_ID, generation: 1 },
      body,
    } as never)) as T
  return {
    close: () => registered.statusWatchers.stopAll(),
    status: (limit: number, cursor?: string) =>
      call<GitStatus>('dev.git.status', {
        worktreeId: WORKTREE_ID,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }),
  }
}

function shapeOf(value: GitStatus) {
  return {
    headRef: value.headRef,
    headSha: value.headSha,
    indexSha: value.indexSha,
    entries: value.entries.map((entry) => ({
      path: entry.path.relativePath,
      staged: entry.staged,
      unstaged: entry.unstaged,
      untracked: entry.untracked,
    })),
  }
}

function legacyEntries(root: string) {
  const v1 = git(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'])
  return parsePorcelainZ(v1.stdout).records.map((record) => ({
    path: record.path,
    staged: record.x === ' ' ? '.' : record.x,
    unstaged: record.y === ' ' ? '.' : record.y,
    untracked: record.x === '?',
  }))
}

async function everyPage(
  status: (limit: number, cursor?: string) => Promise<GitStatus>,
  limit: number
): Promise<GitStatus['entries']> {
  const entries: GitStatus['entries'] = []
  let cursor: string | undefined
  for (;;) {
    const page = await status(limit, cursor)
    entries.push(...page.entries)
    if (page.entries.length < limit) return entries
    cursor = cursorOf(entries.length)
  }
}

let base: string
let repo: string
let host: ReturnType<typeof openHost>

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'adea-status-page-'))
  repo = initRepo(join(base, 'repo'))
  host = openHost(repo)
})

afterEach(() => {
  host.close()
  rmSync(base, { recursive: true, force: true })
})

describe('porcelain v2 page parsing', () => {
  test('a page equals the ordered full listing across renames, conflicts and malformed fields', () => {
    const listing =
      [
        '# branch.oid 0123456789abcdef0123456789abcdef01234567',
        '# branch.head main',
        '1 .M N... 100644 100644 100644 1111111111111111111111111111111111111111 1111111111111111111111111111111111111111 a file.txt',
        '2 R. N... 100644 100644 100644 2222222222222222222222222222222222222222 2222222222222222222222222222222222222222 R100 new name.txt',
        'old name.txt',
        '2 C. N... 100644 100644 100644 2222222222222222222222222222222222222222 2222222222222222222222222222222222222222 C90 copy.txt',
        'u fake.png',
        'u UU N... 100644 100644 100644 100644 3333333333333333333333333333333333333333 4444444444444444444444444444444444444444 5555555555555555555555555555555555555555 conflict.txt',
        '? Zed.txt',
        '? \uE000.txt',
        '? 😀.txt',
        '? trailing-dir/',
        '1 short',
        '2 too-few spaces',
        '# branch.head after-malformed',
      ].join('\0') + '\0'
    const full = parsePorcelainV2Z(listing)
    expect(full.headRef).toBe('after-malformed')
    expect(full.headSha).toBe('0123456789abcdef0123456789abcdef01234567')
    // Porcelain v1 order: tracked (unmerged included) bytewise, then untracked bytewise.
    expect(full.records.map((record) => record.path)).toEqual([
      'a file.txt',
      'conflict.txt',
      'copy.txt',
      'new name.txt',
      'Zed.txt',
      'trailing-dir',
      '\uE000.txt',
      '😀.txt',
    ])
    expect(full.records.find((record) => record.path === 'new name.txt')?.origPath).toBe(
      'old name.txt'
    )
    // A rename's original path is data even when it looks like a conflict kind or a header.
    expect(full.records.find((record) => record.path === 'copy.txt')?.origPath).toBe('u fake.png')
    for (const start of [0, 1, 2, 3, 7, 12, 50]) {
      for (const limit of [0, 1, 2, 3, 10, 50]) {
        const page = parsePorcelainV2ZPage(listing, start, limit)
        expect(page.headRef).toBe(full.headRef)
        expect(page.headSha).toBe(full.headSha)
        expect(page.records).toEqual(full.records.slice(start, start + limit))
      }
    }
  })

  test('a listing without a trailing NUL or a rename original path stays identical page by page', () => {
    const listing = [
      '# branch.oid (initial)',
      '# branch.head main',
      '1 .A N... 100644 000000 000000 0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 added.txt',
      '2 R. N... 100644 100644 100644 2222222222222222222222222222222222222222 2222222222222222222222222222222222222222 R100 tail.txt',
    ].join('\0')
    const full = parsePorcelainV2Z(listing)
    expect(full.headSha).toBeUndefined()
    expect(full.records.map((record) => [record.path, record.origPath])).toEqual([
      ['added.txt', undefined],
      ['tail.txt', undefined],
    ])
    for (const start of [0, 1, 2, 5]) {
      for (const limit of [0, 1, 5]) {
        expect(parsePorcelainV2ZPage(listing, start, limit)).toEqual({
          ...(full.headRef !== undefined ? { headRef: full.headRef } : {}),
          ...(full.headSha !== undefined ? { headSha: full.headSha } : {}),
          records: full.records.slice(start, start + limit),
        })
      }
    }
  })

  test('a page parses only its own records, not every changed entry', () => {
    const records = Array.from(
      { length: 4000 },
      (_, index) =>
        `1 .M N... 100644 100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} src/d${String(index % 40).padStart(2, '0')}/f${String(index).padStart(4, '0')}.txt`
    )
    const listing =
      ['# branch.oid ' + 'c'.repeat(40), '# branch.head main', ...records].join('\0') + '\0'
    const realSlice = String.prototype.slice
    const realSplit = String.prototype.split
    let slices = 0
    let splits = 0
    // oxlint-disable-next-line no-extend-native -- hermetic probe counts parser substring work
    String.prototype.slice = function (this: string, ...args: unknown[]) {
      slices += 1
      return (realSlice as (...args: unknown[]) => string).apply(this, args)
    } as unknown as typeof String.prototype.slice
    // oxlint-disable-next-line no-extend-native -- hermetic probe counts full-listing splits
    String.prototype.split = function (this: string, ...args: unknown[]) {
      splits += 1
      return (realSplit as (...args: unknown[]) => string[]).apply(this, args)
    } as unknown as typeof String.prototype.split
    let page: ReturnType<typeof parsePorcelainV2ZPage>
    let observedSlices = 0
    let observedSplits = 0
    try {
      page = parsePorcelainV2ZPage(listing, 3500, 25)
      observedSlices = slices
      observedSplits = splits
    } finally {
      // oxlint-disable-next-line no-extend-native -- restore the probe
      String.prototype.slice = realSlice
      // oxlint-disable-next-line no-extend-native -- restore the probe
      String.prototype.split = realSplit
    }
    expect(page.records).toHaveLength(25)
    expect(page.records[0]?.path).toBe('src/d20/f3500.txt')
    expect(page.records[24]?.path).toBe('src/d04/f3524.txt')
    // No full-listing split and no per-record slices for the 3500 skipped entries.
    expect(observedSplits).toBe(0)
    expect(observedSlices).toBeLessThan(400)
  })
})

describe('status pagination through the registrar', () => {
  test('a large changed repository pages identically and spawns only status and ls-files', async () => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    const names = Array.from(
      { length: 120 },
      (_, index) => `src/f${String(index).padStart(3, '0')}.txt`
    )
    for (const name of names) writeFileSync(join(repo, name), `base ${name}\n`)
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base'])
    for (const name of names) writeFileSync(join(repo, name), `changed ${name}\n`)
    writeFileSync(join(repo, 'sp ace.txt'), 'untracked\n')
    writeFileSync(join(repo, 'λ-ü.txt'), 'untracked\n')
    writeFileSync(join(repo, 'Zed.txt'), 'untracked\n')
    writeFileSync(join(repo, '😀.txt'), 'untracked\n')

    const full = await host.status(500)
    expect(full.entries).toHaveLength(names.length + 4)
    expect(await everyPage((limit, cursor) => host.status(limit, cursor), 37)).toEqual(full.entries)
    expect(shapeOf(full).entries).toEqual(legacyEntries(repo))

    const realSpawn = Bun.spawn
    const subcommands: string[] = []
    Bun.spawn = ((command: unknown, ...rest: unknown[]) => {
      if (Array.isArray(command) && /(^|\/)git$/.test(String(command[0]))) {
        const args = command.slice(1).map(String)
        let at = 0
        while (args[at] === '-c') at += 2
        subcommands.push(args[at] ?? '')
      }
      return (realSpawn as (...args: unknown[]) => unknown)(command, ...rest)
    }) as typeof Bun.spawn
    try {
      const page = await host.status(37)
      expect(page.entries).toEqual(full.entries.slice(0, 37))
      expect(subcommands).toEqual(['status', 'ls-files'])
    } finally {
      Bun.spawn = realSpawn
    }
  })

  test('a conflicted repository pages in porcelain v1 order and matches porcelain v1', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(repo, name), 'base\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base'])
    git(repo, ['checkout', '-q', '-b', 'side'])
    writeFileSync(join(repo, 'b.txt'), 'side\n')
    git(repo, ['commit', '-qam', 'side'])
    git(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'b.txt'), 'main\n')
    git(repo, ['commit', '-qam', 'main'])
    expect(git(repo, ['merge', '--no-ff', '-q', 'side']).code).not.toBe(0)
    git(repo, ['mv', 'a.txt', 'renamed-a.txt'])
    writeFileSync(join(repo, 'c.txt'), 'changed\n')
    writeFileSync(join(repo, 'z.txt'), 'untracked\n')
    writeFileSync(join(repo, 'A.txt'), 'untracked\n')

    const full = await host.status(500)
    expect(full.entries.find((entry) => entry.path.relativePath === 'b.txt')).toMatchObject({
      staged: 'U',
      unstaged: 'U',
      untracked: false,
    })
    expect(await everyPage((limit, cursor) => host.status(limit, cursor), 2)).toEqual(full.entries)
    expect(shapeOf(full).entries).toEqual(legacyEntries(repo))
  })

  test('a project folder pages only its own entries', async () => {
    const folder = join(repo, 'packages', 'app')
    mkdirSync(folder, { recursive: true })
    for (const name of ['one.txt', 'two.txt', 'three.txt']) {
      writeFileSync(join(folder, name), 'base\n')
      writeFileSync(join(repo, name), 'outside\n')
    }
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base'])
    for (const name of ['one.txt', 'two.txt', 'three.txt']) {
      writeFileSync(join(folder, name), 'changed\n')
      writeFileSync(join(repo, name), 'outside changed\n')
    }
    writeFileSync(join(folder, 'new.txt'), 'untracked\n')
    writeFileSync(join(repo, 'outside-new.txt'), 'untracked\n')

    host.close()
    host = openHost(folder)
    const full = await host.status(500)
    expect(full.entries.map((entry) => entry.path.relativePath)).toEqual([
      'one.txt',
      'three.txt',
      'two.txt',
      'new.txt',
    ])
    expect(await everyPage((limit, cursor) => host.status(limit, cursor), 2)).toEqual(full.entries)
  })
})
