// A merge-back takes the commit its plan showed, not what the branch holds by then.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMergeService } from '../shell/src/dev-runtime/worktrees/merge'
import { git, initRepo } from './worktree-fixtures'

let dir: string
let repoPath: string
let worktreePath: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adea-merge-reviewed-'))
  repoPath = initRepo(join(dir, 'repo'))
  worktreePath = join(dir, 'feature')
  git(repoPath, ['worktree', 'add', '-q', worktreePath, '-b', 'feature'])
  addCommit('reviewed.txt')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function addCommit(name: string): void {
  writeFileSync(join(worktreePath, name), 'work\n')
  git(worktreePath, ['add', '-A'])
  git(worktreePath, ['commit', '-qm', name])
}

function planned() {
  const service = createMergeService({
    dataDir: join(dir, 'data'),
    tempRoot: join(dir, 'merge-temp'),
  })
  const plan = service.planMerge({
    worktreeId: 'wt-1',
    worktreeRoot: worktreePath,
    repoPath,
    targetRef: 'refs/heads/main',
    commitMessage: 'Merge feature',
  })
  return { service, plan }
}

test('a commit made after the review is not merged with it', async () => {
  const { service, plan: pending } = planned()
  const plan = await pending
  addCommit('unreviewed.txt')
  expect((await service.commitMerge({ plan, digest: plan.digest })).state).toBe('merged')
  expect(git(repoPath, ['ls-tree', '--name-only', 'main']).stdout).toBe('README.md\nreviewed.txt\n')
})
