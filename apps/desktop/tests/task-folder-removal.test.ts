// Removing a task folder removes several worktrees at once: what a person still has in one of them
// stays. Real repositories and services.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerTaskFolderRuntime } from '../shell/src/dev-runtime/task-folders/register'
import { createWorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import type {
  TaskFolder,
  TaskFolderPlan,
  TaskFolderRemovePlan,
} from '../../../packages/types/src/task-folder-layout'
import { fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

let f: ReturnType<typeof fixture>
let api: string
let folder: TaskFolder
let run: <T>(operation: string, body: unknown) => Promise<T>

beforeEach(async () => {
  f = fixture()
  api = realpathSync(initRepo(join(f.workspace, 'api')))
  const home = join(f.root, 'home')
  const worktrees = createWorktreeService({
    dataDir: f.dataDir,
    runtimeNodeId: scope.runtimeNodeId,
    roots: f.roots,
    home,
  })
  const members = []
  for (const absolutePath of [f.repoPath, api]) {
    const repo = await worktrees.registerRepo({
      scope,
      projectId: projectIdA,
      absolutePath,
      bookmarkId: f.bookmarkId,
    })
    members.push({ repoId: repo.id, baseRef: 'main' })
  }
  const handlers = new Map<string, (command: unknown) => Promise<unknown>>()
  registerTaskFolderRuntime({
    authority: {
      registerCommandProvider: (operation: string, handler: never) => {
        handlers.set(operation, handler)
        return () => undefined
      },
    } as unknown as ChannelAuthority,
    scope,
    dataDir: f.dataDir,
    worktrees,
    home,
  })
  run = <T>(operation: string, body: unknown) =>
    handlers.get(`dev.taskFolder.${operation}`)!({ body }) as Promise<T>
  const task = { projectId: projectIdA, taskName: 'Fix login', members }
  const plan = await run<TaskFolderPlan>('plan', task)
  folder = await run<TaskFolder>('create', { ...task, planDigest: plan.digest })
})
afterEach(() => f.cleanup())

const memberPath = (repo: string) => {
  const member = folder.members.find((entry) => entry.relativePath.endsWith(repo))!
  return join(folder.root, member.relativePath)
}
const current = async () =>
  (await run<{ items: TaskFolder[] }>('list', { projectId: projectIdA })).items[0]!
const preview = async () =>
  run<TaskFolderRemovePlan>('removePreview', {
    taskFolderId: folder.id,
    expectedVersion: (await current()).version,
  })
const remove = (plan: TaskFolderRemovePlan) =>
  run<TaskFolder>('remove', { taskFolderId: folder.id, planDigest: plan.digest })

test('work written after the preview stays, and is removed only once it is dealt with', async () => {
  const plan = await preview()
  expect(plan.blocked).toBe(false)
  const notes = join(memberPath('api'), 'notes.md')
  writeFileSync(notes, 'only here\n')
  await expect(remove(plan)).rejects.toMatchObject({ code: 'cleanup_partial' })
  expect(readFileSync(notes, 'utf8')).toBe('only here\n')

  const again = await preview()
  expect(again.blocked).toBe(true)
  await expect(remove(again)).rejects.toMatchObject({ code: 'cleanup_blocked' })
  git(memberPath('api'), ['add', '-A'])
  git(memberPath('api'), ['commit', '-qm', 'notes'])
  expect((await remove(await preview())).state).toBe('removed')
  // The branch keeps the commit.
  expect(git(api, ['show', `${folder.branchName}:notes.md`]).stdout).toBe('only here\n')
})
