// The facts a cleanup policy decides on, read from a real checkout: hidden untracked work is not
// "clean", and commits only the branch has are not "pushed".
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, test } from 'bun:test'

import { createCleanupWorktreeFacts } from '../shell/src/dev-runtime/resources/cleanup-facts'
import { git, initRepo, scope } from './worktree-fixtures'

let base: string
let repo: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleanup-policy-facts-'))
  repo = initRepo(join(base, 'checkout'))
  const remote = initRepo(join(base, 'remote.git'), { bare: true })
  git(repo, ['remote', 'add', 'origin', remote])
  git(repo, ['checkout', '-q', '-b', 'v2'])
  git(repo, ['push', '-q', 'origin', 'refs/heads/v2'])
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

const facts = () =>
  createCleanupWorktreeFacts({
    worktrees: {
      getWorktree: () => ({ id: 'wt-1', canonicalRoot: repo, branchRef: 'refs/heads/v2' }) as never,
      leases: { list: () => [] },
    },
    scope,
  })('wt-1')

test('untracked files that the repository hides from status are still work', async () => {
  expect(await facts()).toMatchObject({ clean: 'true' })
  git(repo, ['config', 'status.showUntrackedFiles', 'no'])
  writeFileSync(join(repo, 'draft.txt'), 'draft\n')
  expect(await facts()).toMatchObject({ clean: 'false' })
})

test.each([false, true])(
  'a pushed tag with the branch name does not make the branch pushed (upstream: %p)',
  async (upstream) => {
    if (upstream) git(repo, ['branch', '-q', '--set-upstream-to=origin/v2'])
    git(repo, ['tag', 'v2'])
    expect(await facts()).toMatchObject({ pushed: 'true' })
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'only here'])
    expect(await facts()).toMatchObject({ pushed: 'false' })
  }
)
