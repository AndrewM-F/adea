// What folder sync must never do to work in a folder (adea#317): take a file it could not list, or
// one that only became ignored, for a deletion, or hand back a stash that is not its own.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createFolderSyncRoot } from '../shell/src/dev-runtime/folder-sync/root'
import { runRound, type PairBase } from '../shell/src/dev-runtime/folder-sync/round'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8')

/** Two folders and the pair between them; `sync` runs one round and keeps its base, as a pair does. */
function pair(mode: 'git' | 'files' = 'files') {
  const home = fs.realpathSync(mkdtempSync(join(tmpdir(), 'adea-sync-safety-')))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const side = (name: string) => {
    const root = join(home, name)
    mkdirSync(root)
    const folder = createFolderSyncRoot({ root, stagingDir: join(home, `${name}-staging`) })
    cleanups.push(() => folder.close())
    return { root, folder }
  }
  const here = side('here')
  const there = side('there')
  let base: PairBase = { files: {} }
  return {
    here,
    there,
    async sync() {
      const result = await runRound({
        mode,
        local: here.folder,
        remote: there.folder,
        base,
        localName: 'Laptop',
        remoteName: 'Desktop',
      })
      base = result.base
      return result
    },
  }
}

describe('a file missing from the list is deleted elsewhere only when it is gone', () => {
  test('a folder that cannot be read for a while deletes nothing on the other machine', async () => {
    const { here, there, sync } = pair()
    put(here.root, 'top.txt', 'top')
    put(here.root, 'work/report.txt', 'keep me')
    await sync()
    expect(read(there.root, 'work/report.txt')).toBe('keep me')

    const readDirectory = fs.readdirSync
    const refused = join(here.root, 'work')
    const spy = spyOn(fs, 'readdirSync').mockImplementation(((
      ...args: Parameters<typeof readDirectory>
    ) => {
      if (String(args[0]) === refused)
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      return readDirectory(...args)
    }) as typeof readDirectory)
    try {
      expect((await sync()).moved).toBe(0)
    } finally {
      spy.mockRestore()
    }
    expect(read(there.root, 'work/report.txt')).toBe('keep me')
    expect((await sync()).moved).toBe(0)
  })

  for (const side of ['here', 'there'] as const)
    test(`a project folder missing ${side}, as on an unmounted drive, deletes nothing`, async () => {
      const both = pair()
      const { here, there, sync } = both
      put(here.root, 'top.txt', 'top')
      put(here.root, 'work/report.txt', 'keep me')
      await sync()
      const away = `${both[side].root}-away`
      fs.renameSync(both[side].root, away)
      const other = side === 'here' ? there : here
      await expect(sync()).rejects.toMatchObject({ code: 'unavailable' })
      expect(read(other.root, 'top.txt')).toBe('top')
      expect(read(other.root, 'work/report.txt')).toBe('keep me')

      // Back again, it goes on where it was: a real delete still travels.
      fs.renameSync(away, both[side].root)
      rmSync(join(both[side].root, 'top.txt'))
      expect((await sync()).moved).toBe(1)
      expect(existsSync(join(other.root, 'top.txt'))).toBe(false)
      expect(read(other.root, 'work/report.txt')).toBe('keep me')
    })

  test('a project folder that goes missing right after it was listed deletes nothing', async () => {
    const { here } = pair()
    put(here.root, 'gone.txt', 'gone')
    const { entries } = await here.folder.manifest()
    // What a round asks before it deletes a file the list lacks.
    const ask = () => here.folder.read({ path: 'gone.txt', sha256: entries[0]!.h }, 1)
    rmSync(join(here.root, 'gone.txt'))
    await expect(ask()).rejects.toMatchObject({ code: 'not_found' })
    rmSync(here.root, { recursive: true })
    await expect(ask()).rejects.toMatchObject({ code: 'unavailable' })
  })

  for (const side of ['here', 'there'] as const)
    test(`a file ignored ${side} after it synced stays on both machines`, async () => {
      const both = pair()
      const { here, there, sync } = both
      put(here.root, 'settings.env', 'PORT=1')
      await sync()
      put(there.root, 'settings.env', 'PORT=2')
      await sync()

      put(both[side].root, '.gitignore', '*.env\n')
      await sync()
      await sync()
      expect(read(here.root, '.gitignore')).toBe('*.env\n')
      expect(read(there.root, '.gitignore')).toBe('*.env\n')
      expect(read(here.root, 'settings.env')).toBe('PORT=2')
      expect(read(there.root, 'settings.env')).toBe('PORT=2')
    })

  test('a deleted file, an emptied one and a file that became a folder still travel', async () => {
    const { here, there, sync } = pair()
    put(here.root, 'gone.txt', 'old')
    put(here.root, 'empty.txt', '')
    put(here.root, 'notes', 'a file')
    put(here.root, 'folder/deep.txt', 'in a folder')
    await sync()
    for (const path of ['gone.txt', 'empty.txt', 'notes', 'folder'])
      rmSync(join(here.root, path), { recursive: true })
    put(here.root, 'notes/a.txt', 'a folder now')
    put(here.root, 'folder', 'a file now')
    await sync()
    await sync()
    expect(existsSync(join(there.root, 'gone.txt'))).toBe(false)
    expect(existsSync(join(there.root, 'empty.txt'))).toBe(false)
    expect(read(there.root, 'notes/a.txt')).toBe('a folder now')
    expect(read(there.root, 'folder')).toBe('a file now')
  })
})

test('a rename that only changes case travels from a disk that ignores case', async () => {
  const { here, there } = pair()
  put(here.root, 'readme.md', 'text')
  put(there.root, 'README.md', 'text')
  const { entries } = await there.folder.manifest()
  // Such a disk answers for the old name with the renamed file.
  const local = {
    ...here.folder,
    read: (source: Parameters<typeof here.folder.read>[0], offset: number) =>
      here.folder.read('path' in source ? { ...source, path: 'readme.md' } : source, offset),
  }
  await runRound({
    mode: 'files',
    local,
    remote: there.folder,
    base: { files: { 'README.md': { h: entries[0]!.h } } },
    localName: 'Laptop',
    remoteName: 'Desktop',
  })
  expect(fs.readdirSync(there.root)).toEqual(['readme.md'])
})

describe('Git mode', () => {
  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(['git', ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.toString().trim()
  }

  test('a fast-forward leaves the stash the person made alone when it set nothing aside', async () => {
    const { here, there, sync } = pair('git')
    git(here.root, 'init', '-q', '-b', 'main')
    put(here.root, 'a.txt', 'one\n')
    // A nested checkout recorded as a submodule: moving it is a change git never stashes.
    const nested = join(there.root, 'lib')
    git(here.root, 'add', '-A')
    git(here.root, 'commit', '-q', '-m', 'first')
    const first = git(here.root, 'rev-parse', 'HEAD')
    git(here.root, 'update-index', '--add', '--cacheinfo', `160000,${first},lib`)
    git(here.root, 'commit', '-q', '-m', 'lib')
    git(there.root, 'clone', '-q', here.root, '.')
    git(there.root, 'clone', '-q', here.root, nested)

    put(there.root, 'a.txt', 'set aside by the person\n')
    git(there.root, 'stash', 'push', '-q', '-m', 'mine')
    expect(git(there.root, 'status', '--porcelain')).toBe('M lib')

    put(here.root, 'b.txt', 'two\n')
    git(here.root, 'add', 'b.txt')
    git(here.root, 'commit', '-q', '-m', 'second')
    await sync()

    expect(git(there.root, 'rev-parse', 'HEAD')).toBe(git(here.root, 'rev-parse', 'HEAD'))
    expect(git(there.root, 'stash', 'list')).toContain('mine')
    expect(read(there.root, 'a.txt')).toBe('one\n')
  })
})
