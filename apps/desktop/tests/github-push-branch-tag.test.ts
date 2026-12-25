// Pushing through the GitHub provider moves the branch the person sees, also when the repository
// has a tag of the same name (a `v2` branch released as tag `v2`). Real repositories, local remote.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, test } from 'bun:test'

import type {
  DevCommand,
  FileIdentity,
  GitPushResult,
  MutationPlan,
} from '../../../packages/types/src/dev-runtime'
import { registerGithubRuntime } from '../shell/src/dev-runtime/github/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { git, initRepo, scope } from './worktree-fixtures'

const REPO_ID = 'repo-push-branch-tag'
const WORKTREE_ID = 'wt-push-branch-tag'
const REMOTE = 'https://github.com/acme/widgets.git'

let base: string
let repo: string
let remote: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'github-push-')))
  mkdirSync(join(base, 'acme'))
  remote = initRepo(join(base, 'acme', 'widgets.git'), { bare: true })
  repo = realpathSync(initRepo(join(base, 'checkout')))
  git(repo, ['remote', 'add', 'origin', REMOTE])
  git(repo, ['config', `url.${join(base, 'acme')}/.insteadOf`, 'https://github.com/acme/'])
  git(repo, ['checkout', '-q', '-b', 'v2'])
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

const commitWork = (message: string) => {
  git(repo, ['commit', '-q', '--allow-empty', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).stdout.trim()
}
const shaAt = (path: string, ref: string) => git(path, ['rev-parse', ref]).stdout.trim()

async function push(localSha: string, expectedRemoteSha?: string): Promise<GitPushResult> {
  const handlers = new Map<string, (command: DevCommand) => unknown>()
  const record = {
    repoId: REPO_ID,
    canonicalRoot: repo,
    remote: REMOTE,
    defaultBranch: 'main',
  }
  registerGithubRuntime({
    authority: {
      registerCommandProvider: (operation: string, handler: (command: DevCommand) => unknown) =>
        handlers.set(operation, handler),
    } as never,
    scope,
    dataDir: base,
    resolveRepo: () => record,
    listRepos: () => [record],
    resolveWorktree: () => ({
      canonicalRoot: repo,
      rootIdentity: { ...directoryIdentity(repo).identity } as FileIdentity,
      generation: 1,
      lifecycle: 'ready',
      repoId: REPO_ID,
    }),
    runGh: async () => ({ stdout: '', stderr: 'offline', exitCode: 1 }),
  })
  const run = async <T>(operation: string, body: Record<string, unknown>) =>
    (await handlers.get(operation)!({
      operation,
      scope,
      resource: { kind: 'repository', id: REPO_ID, generation: 1 },
      body,
    } as never)) as T
  const plan = await run<MutationPlan>('dev.github.pushPlan', {
    repoId: REPO_ID,
    worktreeId: WORKTREE_ID,
    ref: 'v2',
    expectedLocalSha: localSha,
    ...(expectedRemoteSha ? { forceWithLease: { expectedRemoteSha } } : {}),
  })
  expect(plan.blockers).toEqual([])
  return run<GitPushResult>('dev.github.pushCommit', {
    planId: plan.id,
    planDigest: plan.digest,
  })
}

test('a branch goes up although a tag on the same commit has its name', async () => {
  const work = commitWork('release')
  git(repo, ['tag', 'v2'])

  expect(await push(work)).toMatchObject({ ref: 'v2', remoteSha: work, upstreamSet: true })
  expect(shaAt(remote, 'refs/heads/v2')).toBe(work)
  expect(git(repo, ['config', 'branch.v2.merge']).stdout.trim()).toBe('refs/heads/v2')
})

test('a force push replaces the branch and leaves the tag of the same name alone', async () => {
  const released = commitWork('release')
  git(repo, ['tag', 'v2'])
  git(repo, ['push', '-q', 'origin', 'refs/heads/v2:refs/heads/v2', 'refs/tags/v2:refs/tags/v2'])
  git(repo, ['commit', '-q', '--amend', '--allow-empty', '-m', 'release, reworded'])
  const reworded = shaAt(repo, 'HEAD')

  expect(await push(reworded, released)).toMatchObject({ forced: true, remoteSha: reworded })
  expect(shaAt(remote, 'refs/heads/v2')).toBe(reworded)
  expect(shaAt(remote, 'refs/tags/v2')).toBe(released)
})
