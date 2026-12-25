// Updating a pull request branch from its base names exactly the files left in conflict, so a
// half-finished merge is never reported as a plain failure. Real repositories, scripted `gh`.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, test } from 'bun:test'

import type {
  DevCommand,
  FileIdentity,
  GitUpdateBranchResult,
  MutationPlan,
} from '../../../packages/types/src/dev-runtime'
import { registerGithubRuntime } from '../shell/src/dev-runtime/github/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { git, initRepo, scope } from './worktree-fixtures'

const REPO_ID = 'repo-update-branch'
const PULL_REQUEST = 'gh:acme/widgets#7'
const REMOTE = 'https://github.com/acme/widgets.git'

let base: string
let repo: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'github-update-branch-')))
  repo = realpathSync(initRepo(join(base, 'checkout')))
  git(repo, ['remote', 'add', 'origin', REMOTE])
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

const write = (name: string, content: string) => writeFileSync(join(repo, name), content)
const commitAll = (message: string) => {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).stdout.trim()
}

async function updateBranch(headSha: string, baseSha: string): Promise<GitUpdateBranchResult> {
  const handlers = new Map<string, (command: DevCommand) => unknown>()
  const record = { repoId: REPO_ID, canonicalRoot: repo, remote: REMOTE, defaultBranch: 'main' }
  const side = (ref: string, sha: string) => ({
    ref,
    sha,
    repo: { name: 'widgets', owner: { login: 'acme' } },
  })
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
    runGh: async (args) =>
      args[1] === 'repos/acme/widgets/pulls/7'
        ? {
            stdout: JSON.stringify({
              number: 7,
              title: 'Feature',
              body: '',
              state: 'open',
              draft: false,
              merged: false,
              user: { login: 'octocat' },
              head: side('feature', headSha),
              base: side('main', baseSha),
              html_url: 'https://github.com/acme/widgets/pull/7',
              mergeable: false,
              updated_at: '2026-09-01T10:00:00Z',
              labels: [],
            }),
            stderr: '',
            exitCode: 0,
          }
        : { stdout: '', stderr: 'unexpected', exitCode: 1 },
  })
  const run = async <T>(operation: string, body: Record<string, unknown>) =>
    (await handlers.get(operation)!({
      operation,
      scope,
      resource: { kind: 'pull_request', id: PULL_REQUEST, generation: 1 },
      body,
    } as never)) as T
  const plan = await run<MutationPlan>('dev.github.updateBranchPlan', {
    pullRequestId: PULL_REQUEST,
    worktreeId: 'wt-update-branch',
    expectedGeneration: 1,
    strategy: 'merge',
    expectedHeadSha: headSha,
    expectedBaseSha: baseSha,
  })
  return run<GitUpdateBranchResult>('dev.github.updateBranchCommit', {
    planId: plan.id,
    planDigest: plan.digest,
  })
}

test('a file deleted here and edited in the base is a conflict, not a failed update', async () => {
  write('gone.txt', 'one\n')
  commitAll('start')
  git(repo, ['checkout', '-q', '-b', 'feature'])
  git(repo, ['rm', '-q', 'gone.txt'])
  const head = commitAll('delete it')
  git(repo, ['checkout', '-q', 'main'])
  write('gone.txt', 'two\n')
  const main = commitAll('edit it')
  git(repo, ['checkout', '-q', 'feature'])

  expect(await updateBranch(head, main)).toMatchObject({
    state: 'conflicted',
    conflictedPaths: ['gone.txt'],
  })
})

test('a file the base renamed cleanly is not listed among the conflicts', async () => {
  write('USAGE.md', 'how to use it\nstep one\nstep two\n')
  write('clash.txt', 'start\n')
  commitAll('start')
  git(repo, ['checkout', '-q', '-b', 'feature'])
  write('clash.txt', 'feature\n')
  const head = commitAll('feature')
  git(repo, ['checkout', '-q', 'main'])
  git(repo, ['mv', 'USAGE.md', 'guide.md'])
  write('clash.txt', 'main\n')
  const main = commitAll('rename')
  git(repo, ['checkout', '-q', 'feature'])

  expect(await updateBranch(head, main)).toMatchObject({
    state: 'conflicted',
    conflictedPaths: ['clash.txt'],
  })
})
