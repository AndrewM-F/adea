// Source Control acts on exactly the files the person picked: no other file, no staged work when
// only later edits were discarded, and nothing at all when a request cannot be carried out whole.
// Real repositories; file names are the ones git gives a meaning to.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type {
  DevCommand,
  DiffHunk,
  FileIdentity,
  GitStatus,
  MutationPlan,
} from '../../../packages/types/src/dev-runtime'
import { registerGitRuntime } from '../shell/src/dev-runtime/git/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { git, initRepo, scope } from './worktree-fixtures'

const WORKTREE_ID = 'wt-git-exact-files'

let base: string
let repo: string
let host: ReturnType<typeof openHost>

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
  const run = async <T>(operation: string, body: Record<string, unknown>) =>
    (await handlers.get(operation)!({
      operation,
      scope,
      resource: { kind: 'worktree', id: WORKTREE_ID, generation: 1 },
      body,
    } as never)) as T
  const paths = (names: readonly string[]) =>
    names.map((relativePath) => ({
      worktreeId: WORKTREE_ID,
      rootIdentity: identity,
      relativePath,
    }))
  return {
    close: () => registered.statusWatchers.stopAll(),
    stage: (...names: string[]) =>
      run<GitStatus>('dev.git.stage', { worktreeId: WORKTREE_ID, paths: paths(names) }),
    unstage: (...names: string[]) =>
      run<GitStatus>('dev.git.unstage', { worktreeId: WORKTREE_ID, paths: paths(names) }),
    planDiscard: (...names: string[]) =>
      run<MutationPlan>('dev.git.discardPlan', { worktreeId: WORKTREE_ID, paths: paths(names) }),
    commitDiscard: (plan: MutationPlan) =>
      run<GitStatus>('dev.git.discardCommit', { planId: plan.id, planDigest: plan.digest }),
    checkpoint: () => run<{ id: string }>('dev.git.checkpoint', { worktreeId: WORKTREE_ID }),
    restore: async (checkpointId: string, ...names: string[]) => {
      const plan = await run<MutationPlan>('dev.git.restorePlan', {
        worktreeId: WORKTREE_ID,
        checkpointId,
        ...(names.length > 0 ? { paths: paths(names) } : {}),
      })
      return run<GitStatus>('dev.git.restoreCommit', { planId: plan.id, planDigest: plan.digest })
    },
    diff: async (mode: 'worktree' | 'staged' | 'commit', name?: string, ref?: string) =>
      (
        await run<{ items: DiffHunk[] }>('dev.git.diff', {
          worktreeId: WORKTREE_ID,
          mode,
          ...(name ? { path: paths([name])[0] } : {}),
          ...(ref ? { ref } : {}),
        })
      ).items,
    stageHunk: async (hunk: DiffHunk) => {
      const plan = await run<MutationPlan>('dev.git.hunkStagingPlan', {
        worktreeId: WORKTREE_ID,
        direction: 'stage',
        hunks: [hunk],
      })
      return run<GitStatus>('dev.git.hunkStagingCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
    },
  }
}

const write = (name: string, content: string | Uint8Array) => {
  mkdirSync(dirname(join(repo, name)), { recursive: true })
  writeFileSync(join(repo, name), content)
}
const read = (name: string) => readFileSync(join(repo, name), 'utf8')
const commit = (...names: string[]) => {
  git(repo, ['--literal-pathspecs', 'add', '--', ...names])
  git(repo, ['commit', '-q', '-m', 'base'])
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'adea-git-exact-'))
  repo = initRepo(join(base, 'repo'))
  host = openHost(repo)
})
afterEach(() => {
  host.close()
  rmSync(base, { recursive: true, force: true })
})

describe('discarding the edits of a row', () => {
  test('keeps a rename that was staged, at its new name', async () => {
    write('old.ts', 'line one\nline two\nline three\n')
    commit('old.ts')
    git(repo, ['mv', 'old.ts', 'renamed.ts'])
    write('renamed.ts', 'line one\nline two\nline three\nscratch\n')
    await host.commitDiscard(await host.planDiscard('renamed.ts'))
    expect(read('renamed.ts')).toBe('line one\nline two\nline three\n')
  })

  test('takes the version of the current branch for a conflicted file', async () => {
    write('both.ts', 'base\n')
    commit('both.ts')
    git(repo, ['checkout', '-q', '-b', 'theirs'])
    write('both.ts', 'theirs\n')
    commit('both.ts')
    git(repo, ['checkout', '-q', 'main'])
    write('both.ts', 'ours\n')
    commit('both.ts')
    git(repo, ['merge', '-q', 'theirs'])
    expect(read('both.ts')).toContain('<<<<<<<')
    await host.commitDiscard(await host.planDiscard('both.ts'))
    expect(read('both.ts')).toBe('ours\n')
  })

  test('brings back a file that was deleted', async () => {
    write('gone.ts', 'kept\n')
    commit('gone.ts')
    rmSync(join(repo, 'gone.ts'))
    await host.commitDiscard(await host.planDiscard('gone.ts'))
    expect(read('gone.ts')).toBe('kept\n')
  })

  test('never empties a new file git was only told about', async () => {
    write('planned.ts', 'not in git yet\n')
    git(repo, ['add', '-N', 'planned.ts'])
    const plan = await host.planDiscard('planned.ts')
    expect(plan.blockers).toHaveLength(1)
    await expect(host.commitDiscard(plan)).rejects.toMatchObject({ code: 'invalid_state' })
    expect(read('planned.ts')).toBe('not in git yet\n')
  })

  test('a plan that names a blocker cannot be carried out in part', async () => {
    write('src/a.ts', 'a\n')
    commit('src/a.ts')
    write('src/a.ts', 'a edited\n')
    const plan = await host.planDiscard('src')
    expect(plan.blockers).not.toEqual([])
    await expect(host.commitDiscard(plan)).rejects.toMatchObject({ code: 'invalid_state' })
    expect(read('src/a.ts')).toBe('a edited\n')
  })
})

test('a failed unstage never stages the deletion of the file instead', async () => {
  write('kept.ts', 'one\n')
  commit('kept.ts')
  write('kept.ts', 'two\n')
  await host.stage('kept.ts')
  // HEAD's tree cannot be read, as in a damaged or partly fetched repository.
  const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim()
  rmSync(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true })
  await expect(host.unstage('kept.ts')).rejects.toMatchObject({ code: 'invalid_state' })
  expect(git(repo, ['ls-files']).stdout).toContain('kept.ts')
})

describe('the diff of a file', () => {
  test('of a staged rename shows the edit, not every line as new', async () => {
    write('old name.ts', 'one\ntwo\nthree\nfour\n')
    commit('old name.ts')
    git(repo, ['mv', 'old name.ts', 'new name.ts'])
    write('new name.ts', 'one\ntwo\nthree\nFOUR\n')
    await host.stage('new name.ts')
    const [hunk, ...more] = await host.diff('staged', 'new name.ts')
    expect(more).toEqual([])
    expect(hunk?.oldPath?.relativePath).toBe('old name.ts')
    expect(hunk?.lines.filter((line) => line.kind !== 'context').map((line) => line.text)).toEqual([
      'four',
      'FOUR',
    ])
  })

  test('of a merge commit shows what the merge brought in', async () => {
    write('a.ts', 'a\n')
    commit('a.ts')
    git(repo, ['checkout', '-q', '-b', 'side'])
    write('b.ts', 'b\n')
    commit('b.ts')
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['merge', '-q', '--no-ff', '-m', 'merge', 'side'])
    expect(
      (await host.diff('commit', undefined, 'HEAD')).map((hunk) => hunk.path.relativePath)
    ).toEqual(['b.ts'])
  })

  for (const name of [
    ':starts with a colon.txt',
    'say "hi".txt',
    'tab\there.txt',
    'line\nbreak.txt',
    'naïve "é".txt',
  ])
    test(`names ${JSON.stringify(name)} as it is and stages its hunk`, async () => {
      write(name, 'one\n')
      commit(name)
      write(name, 'two\n')
      const hunks = await host.diff('worktree', name)
      expect(hunks.map((hunk) => hunk.path.relativePath)).toEqual([name])
      await host.stageHunk(hunks[0]!)
      expect(git(repo, ['show', `:${name}`]).stdout).toBe('two\n')
    })
})

test('staging everything leaves a conflicted file as it is, and takes any other name', async () => {
  write('both.ts', 'base\n')
  write('edited.ts', 'one\n')
  write('gone.ts', 'one\n')
  commit('both.ts', 'edited.ts', 'gone.ts')
  git(repo, ['checkout', '-q', '-b', 'theirs'])
  write('both.ts', 'theirs\n')
  commit('both.ts')
  git(repo, ['checkout', '-q', 'main'])
  write('both.ts', 'ours\n')
  commit('both.ts')
  git(repo, ['merge', '-q', 'theirs'])
  // With nothing else to stage, the conflict still stays.
  expect((await host.stage('.')).entries.map((entry) => entry.staged)).toEqual(['U'])
  write('edited.ts', 'two\n')
  rmSync(join(repo, 'gone.ts'))
  write(':colon.ts', 'new\n')
  if (process.platform !== 'win32') write('back\\slash.ts', 'new\n')
  const status = await host.stage('.')
  const codes = Object.fromEntries(
    status.entries.map((entry) => [entry.path.relativePath, `${entry.staged}${entry.unstaged}`])
  )
  expect(codes['both.ts']).toBe('UU')
  expect(codes['edited.ts']).toBe('M.')
  expect(codes['gone.ts']).toBe('D.')
  expect(codes[':colon.ts']).toBe('A.')
  if (process.platform !== 'win32') expect(codes['back\\slash.ts']).toBe('A.')
})
