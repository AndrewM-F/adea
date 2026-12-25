// How folder sync talks to git (adea#317): many changed files are asked about together instead of
// one git process each, it sets aside exactly the files the commits already hold, and a repository
// without a work tree is still walked.
import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFolderSyncRoot } from '../shell/src/dev-runtime/folder-sync/root'
import { runRound, type PairBase } from '../shell/src/dev-runtime/folder-sync/round'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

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

/** The commit `main` is at, and whether anything is stashed: read as files, with no git to wait for. */
const head = (root: string) => readFileSync(join(root, '.git/refs/heads/main'), 'utf8').trim()
const stashed = (root: string) => existsSync(join(root, '.git/refs/stash'))

function home(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sync-git-calls-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function folderAt(root: string, stagingDir: string) {
  const folder = createFolderSyncRoot({ root, stagingDir })
  cleanups.push(() => folder.close())
  return folder
}

/** Two checkouts of one repository holding `files`; `sync` runs one round and keeps its base. */
function checkouts(files: Readonly<Record<string, string>>) {
  const parent = home()
  const here = join(parent, 'here')
  const there = join(parent, 'there')
  mkdirSync(here)
  git(here, 'init', '-q', '-b', 'main')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(here, name), text)
  git(here, 'add', '-A')
  git(here, 'commit', '-q', '-m', 'first')
  git(parent, 'clone', '-q', here, 'there')
  const local = folderAt(here, join(parent, 'here-staging'))
  const remote = folderAt(there, join(parent, 'there-staging'))
  let base: PairBase = { files: {} }
  return {
    here,
    there,
    commit() {
      git(here, 'add', '-A')
      git(here, 'commit', '-q', '-m', 'next')
    },
    async sync() {
      const result = await runRound({
        mode: 'git',
        local,
        remote,
        base,
        localName: 'Laptop',
        remoteName: 'Desktop',
      })
      base = result.base
      return result
    },
  }
}

/** The git processes `run` starts. */
async function gitProcesses(run: () => Promise<unknown>): Promise<number> {
  const spawn = spyOn(Bun, 'spawn')
  try {
    await run()
    return spawn.mock.calls.length
  } finally {
    spawn.mockRestore()
  }
}

test('commits that already arrived as work in progress take fewer git processes than files', async () => {
  const names = Array.from({ length: 30 }, (_, index) => `file-${index}.txt`)
  const pair = checkouts(Object.fromEntries(names.map((name) => [name, 'one\n'])))
  for (const root of [pair.here, pair.there])
    for (const name of names) {
      writeFileSync(join(root, name), 'two\n')
      writeFileSync(join(root, `new-${name}`), 'new\n')
    }
  pair.commit()
  expect(await gitProcesses(pair.sync)).toBeLessThan(names.length * 2)
  expect(head(pair.there)).toBe(head(pair.here))
  expect(git(pair.there, 'status', '--porcelain')).toBe('')
  expect(stashed(pair.there)).toBe(false)
})

test('a round over two checkouts in step starts four git processes for each', async () => {
  const pair = checkouts({ 'a.txt': 'one\n' })
  expect(await gitProcesses(pair.sync)).toBe(8)
})

test('a file edited while git compares it is not set aside', async () => {
  const pair = checkouts({ 'a.txt': 'one\n' })
  writeFileSync(join(pair.here, 'new.txt'), 'new\n')
  pair.commit()
  writeFileSync(join(pair.there, 'new.txt'), 'new\n')
  const start = Bun.spawn
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((...args: Parameters<typeof start>) => {
    if (!(args[0] as unknown as string[]).includes('hash-object')) return start(...args)
    // Git answers for the file as it was; by the time the answer is read, it has been edited.
    const answer = git(pair.there, 'hash-object', '--', 'new.txt')
    writeFileSync(join(pair.there, 'new.txt'), 'typed meanwhile\n')
    return start([process.execPath, '-e', `console.log('${answer}')`], args[1])
  }) as typeof start)
  try {
    await pair.sync()
  } finally {
    spawn.mockRestore()
  }
  // Git will not put its own version back over it: both are kept, the edit in the stash.
  expect(git(pair.there, 'show', 'stash@{0}^3:new.txt')).toBe('typed meanwhile')
})

test('files the commits hold differently stay as work in progress', async () => {
  const pair = checkouts({ 'same.txt': 'one\n', 'mine.txt': 'one\n' })
  await pair.sync()
  writeFileSync(join(pair.here, 'same.txt'), 'two\n')
  writeFileSync(join(pair.here, 'added.txt'), 'added\n')
  pair.commit()
  writeFileSync(join(pair.there, 'same.txt'), 'two\n')
  writeFileSync(join(pair.there, 'added.txt'), 'added\n')
  writeFileSync(join(pair.there, 'mine.txt'), 'mine\n')
  writeFileSync(join(pair.there, 'only-mine.txt'), 'only mine\n')
  await pair.sync()
  expect(head(pair.there)).toBe(head(pair.here))
  expect(git(pair.there, 'status', '--porcelain').split('\n').toSorted()).toEqual([
    '?? only-mine.txt',
    'M mine.txt',
  ])
  expect(readFileSync(join(pair.there, 'mine.txt'), 'utf8')).toBe('mine\n')
  expect(stashed(pair.there)).toBe(false)
})

test('a bare repository, which git lists no files for, is listed by its files', async () => {
  const base = home()
  const bare = join(base, 'bare')
  git(base, 'init', '-q', '--bare', 'bare')
  writeFileSync(join(bare, 'notes.txt'), 'notes\n')
  const listed = await folderAt(bare, join(base, 'staging')).manifest()
  expect(listed.entries.map((entry) => entry.p)).toContain('notes.txt')
  expect(listed.git).toBeUndefined()
  expect(existsSync(join(bare, 'HEAD'))).toBe(true)
})
