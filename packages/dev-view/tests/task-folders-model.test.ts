import { describe, expect, test } from 'bun:test'

import type { Repo, TaskFolder, TaskFolderReview } from '../../../packages/types/src/dev-runtime'
import {
  blockerSentence,
  defaultBase,
  diffLabel,
  folderChip,
  formProblem,
  memberChip,
  memberChoices,
  pullRequestBase,
  pullRequestBody,
  repoName,
  reviewTotals,
} from '../src/task-folders/task-folders-model'
import { openMemberPullRequest, openedSentence } from '../src/task-folders/task-folders-runtime'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const repo = (id: string, root: string, overrides: Partial<Repo> = {}): Repo =>
  ({
    id,
    scope,
    kind: 'git',
    lifecycle: 'ready',
    canonicalRoot: root,
    projectIds: ['p'],
    version: 1,
    ...overrides,
  }) as Repo

const folder: TaskFolder = {
  id: 't',
  projectId: 'p',
  taskName: 'Shared toolbar',
  taskSlug: 'shared-toolbar',
  branchName: 'adea/shared-toolbar',
  root: '/home/me/.adea/worktrees/.task-folders/p/shared-toolbar',
  state: 'ready',
  members: [
    {
      repoId: 'r1',
      relativePath: 'adea',
      baseRef: 'origin/main',
      branchName: 'adea/shared-toolbar',
      baseSha: 'a'.repeat(40),
      lifecycle: 'ready',
      worktreeId: 'w1',
      generation: 2,
    },
    {
      repoId: 'r2',
      relativePath: 'packages/ui',
      baseRef: 'main',
      branchName: 'adea/shared-toolbar',
      baseSha: 'b'.repeat(40),
      lifecycle: 'ready',
      worktreeId: 'w2',
      generation: 1,
    },
  ],
  version: 3,
  createdAt: '2026-12-15T10:00:00.000Z',
  updatedAt: '2026-12-15T10:00:00.000Z',
}

describe('task folders model', () => {
  test('the form lists git repositories by name, each on its default branch', () => {
    const choices = memberChoices([
      repo('r2', '/code/ui', { defaultRef: 'develop' }),
      repo('r1', 'C:\\code\\adea\\'),
      repo('r3', '/code/notes', { kind: 'folder' }),
    ])
    expect(choices.map((choice) => [choice.name, choice.baseRef, choice.chosen])).toEqual([
      // No default named: what its checkout has out, never a guessed `main` (adea#401).
      ['adea', 'HEAD', false],
      ['ui', 'develop', false],
    ])
    expect(memberChoices([repo('r1', '/code/adea')])[0]?.chosen).toBe(true)
    expect(repoName('/a/b/')).toBe('b')
  })

  test('a master repository starts from master, not main (adea#401)', () => {
    const choices = memberChoices([
      repo('r1', '/code/legacy', { defaultRef: 'refs/heads/master' }),
      repo('r2', '/code/app', { defaultRef: 'refs/heads/main' }),
    ])
    expect(choices.map((choice) => [choice.name, choice.baseRef])).toEqual([
      ['app', 'main'],
      ['legacy', 'master'],
    ])
    expect(defaultBase(undefined)).toBe('HEAD')
    expect(defaultBase('refs/heads/')).toBe('HEAD')
    expect(defaultBase('origin/trunk')).toBe('origin/trunk')
  })

  test('the form says what is missing before it can be previewed', () => {
    const chosen = { repoId: 'r', name: 'adea', chosen: true, baseRef: 'main' }
    expect(formProblem(' ', [chosen])).toBe('Name the task.')
    expect(formProblem('x', [{ ...chosen, chosen: false }])).toBe('Choose at least one repository.')
    expect(formProblem('x', [{ ...chosen, baseRef: '' }])).toBe(
      'Every chosen repository needs a base branch.'
    )
    expect(formProblem('x', [chosen])).toBeUndefined()
  })

  test('every state has a chip, and diffs read as one line', () => {
    expect(folderChip('failed')).toEqual({ tone: 'danger', label: 'Needs attention' })
    expect(memberChip('missing').tone).toBe('warning')
    const member = {
      repoId: 'r',
      relativePath: 'ui',
      branchName: 'b',
      baseRef: 'main',
      available: true,
      added: 4,
      removed: 1,
      filesChanged: 1,
    }
    expect(diffLabel(member)).toBe('+4 −1 · 1 file')
    expect(diffLabel({ ...member, filesChanged: 0 })).toBe('No changes')
    expect(diffLabel({ ...member, available: false })).toBe('Not available')
    const review: TaskFolderReview = {
      taskFolderId: 't',
      members: [member, { ...member, relativePath: 'adea', filesChanged: 0, added: 0, removed: 0 }],
    }
    expect(reviewTotals(review)).toEqual({
      added: 4,
      removed: 1,
      filesChanged: 1,
      changedMembers: 1,
    })
  })

  test('a request targets the base as a branch, never a commit or a tag', () => {
    expect(pullRequestBase('origin/main')).toBe('main')
    expect(pullRequestBase('refs/heads/release/3')).toBe('release/3')
    expect(pullRequestBase('refs/remotes/fork/main')).toBe('main')
    expect(pullRequestBase('develop')).toBe('develop')
    expect(pullRequestBase('a'.repeat(40))).toBeUndefined()
    expect(pullRequestBase('refs/tags/v1')).toBeUndefined()
    expect(pullRequestBase('HEAD')).toBeUndefined()
    expect(pullRequestBody(folder, 'adea')).toBe(
      'Task: Shared toolbar\n\nChanged together with:\n- packages/ui'
    )
  })

  test('blockers read as plain sentences', () => {
    expect(blockerSentence({ code: 'dirty', detail: 'untracked files would be lost' })).toBe(
      'Untracked files would be lost.'
    )
    expect(blockerSentence({ code: 'dirty', detail: 'working tree has uncommitted' })).toBe(
      'Uncommitted changes would be lost.'
    )
    expect(blockerSentence({ code: 'gitdir_unproven', detail: 'gitdir could not be proven' })).toBe(
      'Gitdir could not be proven.'
    )
  })
})

describe('opening a member request reuses Source control’s operations', () => {
  const member = {
    repoId: 'r1',
    relativePath: 'adea',
    baseRef: 'origin/main',
    worktreeId: 'w1',
    generation: 2,
  }
  type Call = { operation: string; body: Record<string, unknown>; resource?: unknown }
  const runtime = (answers: Record<string, unknown>) => {
    const calls: Call[] = []
    return {
      calls,
      execute: async (command: Call) => {
        calls.push(command)
        const answer = answers[command.operation]
        if (answer instanceof Error)
          return { ok: false, error: { code: 'invalid_state', message: answer.message } }
        if (answer === undefined)
          return {
            ok: false,
            error: { code: 'remote_host_untrusted', message: 'remote elsewhere' },
          }
        return { ok: true, value: answer }
      },
    }
  }

  test('a GitLab member is pushed with git and gets a draft merge request on its base branch', async () => {
    const fake = runtime({
      'dev.gitlab.repository': {},
      'dev.git.status': { headRef: 'adea/shared-toolbar', headSha: 'c'.repeat(40) },
      'dev.gitlab.pullRequestSummaries': { items: [] },
      'dev.git.pushPlan': { id: 'plan', digest: 'd'.repeat(64), blockers: [] },
      'dev.git.pushCommit': {},
      'dev.gitlab.createPullRequest': { id: 'mr', number: 12, headRef: 'adea/shared-toolbar' },
    })
    const result = await openMemberPullRequest(fake as never, scope, folder, member)
    expect(result).toEqual({ ok: true, value: { forge: 'gitlab', number: 12, existing: false } })
    expect(fake.calls.map((call) => call.operation)).toEqual([
      'dev.github.repository',
      'dev.gitlab.repository',
      'dev.git.status',
      'dev.gitlab.pullRequestSummaries',
      'dev.git.pushPlan',
      'dev.git.pushCommit',
      'dev.gitlab.createPullRequest',
    ])
    const create = fake.calls.at(-1)!
    expect(create.body).toMatchObject({
      repoId: 'r1',
      headRef: 'adea/shared-toolbar',
      baseRef: 'main',
      title: 'Shared toolbar',
      draft: true,
    })
    expect(fake.calls[4]?.resource).toEqual({ kind: 'worktree', id: 'w1', generation: 2 })
    if (result.ok) expect(openedSentence(result.value)).toBe('Draft merge request !12 created.')
  })

  test('an open request is reused, and push blockers stop before anything is created', async () => {
    const open = runtime({
      'dev.github.repository': {},
      'dev.git.status': { headRef: 'adea/shared-toolbar', headSha: 'c'.repeat(40) },
      'dev.github.pullRequests': {
        items: [
          { id: 'pr', number: 4, headRef: 'adea/shared-toolbar', url: 'https://example.invalid/4' },
        ],
      },
    })
    const reused = await openMemberPullRequest(open as never, scope, folder, member)
    expect(reused.ok && reused.value).toMatchObject({ forge: 'github', number: 4, existing: true })
    expect(open.calls.some((call) => call.operation.includes('push'))).toBe(false)

    const blocked = runtime({
      'dev.github.repository': {},
      'dev.git.status': { headRef: 'adea/shared-toolbar', headSha: 'c'.repeat(40) },
      'dev.github.pullRequests': { items: [] },
      'dev.github.pushPlan': {
        id: 'p',
        digest: 'd'.repeat(64),
        blockers: [{ message: 'no remote' }],
      },
    })
    expect(await openMemberPullRequest(blocked as never, scope, folder, member)).toEqual({
      ok: false,
      message: 'no remote',
    })
    expect(blocked.calls.some((call) => call.operation === 'dev.github.createPullRequest')).toBe(
      false
    )
  })

  test('a remote on another host is said plainly', async () => {
    const elsewhere = runtime({})
    const result = await openMemberPullRequest(elsewhere as never, scope, folder, member)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('not on GitHub or GitLab')
  })
})
