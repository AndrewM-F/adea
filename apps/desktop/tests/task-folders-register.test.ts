// Task folders on this computer (adea#401): what is left when the app ends while one is made.
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { DevCommand, TaskFolder } from '@adea-ai/types/dev-runtime'
import { registerTaskFolderRuntime } from '../shell/src/dev-runtime/task-folders/register'
import { createWorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

type World = ReturnType<typeof fixture>

/** The host as one run of the app composes it. */
function start(f: World) {
  const home = join(f.root, 'home')
  const worktrees = createWorktreeService({
    dataDir: f.dataDir,
    runtimeNodeId: scope.runtimeNodeId,
    roots: f.roots,
    home,
    clock: () => new Date(),
  })
  const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  registerTaskFolderRuntime({
    authority: {
      registerCommandProvider: (operation: string, handler: never) =>
        void providers.set(operation, handler),
    } as never,
    scope,
    dataDir: f.dataDir,
    worktrees,
    home,
  })
  const run = async <T>(operation: string, body: unknown) =>
    (await providers.get(operation)!({ body } as DevCommand)) as T
  return { worktrees, run }
}

/** A task folder of two repositories, as it is stored when the app was killed before the second
 *  member was written down: `creating`, with a worktree nothing names. */
async function interruptedTaskFolder(f: World) {
  const first = start(f)
  const other = initRepo(join(f.workspace, 'other'))
  const members = []
  for (const absolutePath of [f.repoPath, other]) {
    const repo = await first.worktrees.registerRepo({
      scope,
      projectId: projectIdA,
      absolutePath,
      bookmarkId: f.bookmarkId,
    })
    members.push({ repoId: repo.id, baseRef: 'main' })
  }
  const body = { projectId: projectIdA, taskName: 'Ship it', members }
  const { digest } = await first.run<{ digest: string }>('dev.taskFolder.plan', body)
  const made = await first.run<TaskFolder>('dev.taskFolder.create', { ...body, planDigest: digest })
  const file = join(f.dataDir, 'dev-runtime', 'task-folders', 'task-folders.json')
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  envelope.records[0].state = 'creating'
  delete envelope.records[0].members[1].worktreeId
  delete envelope.records[0].members[1].generation
  writeFileSync(file, JSON.stringify(envelope))
  return { made, other }
}

test('a task folder the app ended while making can be removed after a restart', async () => {
  const f = fixture()
  try {
    const { made, other } = await interruptedTaskFolder(f)
    const { run } = start(f)
    const { items } = await run<{ items: TaskFolder[] }>('dev.taskFolder.list', {})
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: made.id, state: 'failed' })
    expect(items[0]!.failure).toContain('Adea closed')

    const plan = await run<{ blocked: boolean; members: unknown[]; digest: string }>(
      'dev.taskFolder.removePreview',
      { taskFolderId: made.id, expectedVersion: items[0]!.version }
    )
    expect(plan.blocked).toBe(false)
    expect(plan.members).toHaveLength(2)
    await run('dev.taskFolder.remove', { taskFolderId: made.id, planDigest: plan.digest })
    expect(existsSync(made.root)).toBe(false)
    expect((await run<{ items: TaskFolder[] }>('dev.taskFolder.list', {})).items).toEqual([])
    expect(git(other, ['worktree', 'list']).stdout.trim().split('\n')).toHaveLength(1)
  } finally {
    f.cleanup()
  }
})

test('work in a member the app ended before writing down still blocks its removal', async () => {
  const f = fixture()
  try {
    const { made } = await interruptedTaskFolder(f)
    const member = join(made.root, ...made.members[1]!.relativePath.split('/'))
    writeFileSync(join(member, 'notes.txt'), 'mine\n')
    const { run } = start(f)
    const [stored] = (await run<{ items: TaskFolder[] }>('dev.taskFolder.list', {})).items
    const plan = await run<{ blocked: boolean; digest: string }>('dev.taskFolder.removePreview', {
      taskFolderId: made.id,
      expectedVersion: stored!.version,
    })
    expect(plan.blocked).toBe(true)
    await expect(
      run('dev.taskFolder.remove', { taskFolderId: made.id, planDigest: plan.digest })
    ).rejects.toMatchObject({ code: 'cleanup_blocked' })
    expect(readdirSync(member)).toContain('notes.txt')
  } finally {
    f.cleanup()
  }
})
