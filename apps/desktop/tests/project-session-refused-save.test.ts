// A change the store could not write is reported as failed. It must then not have happened: a session
// left archived in memory would leave the list with its terminals still running, refuse every retry as
// "already archived", and reach the file with whatever is written next.
import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  registerProjectSessionRuntime,
  type ProjectSessionRuntime,
} from '../shell/src/dev-runtime/project-session/register'
import type { DevCommand, DevOperation } from '../../../packages/types/src/dev-runtime'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const project = {
  id: '00000000-0000-4000-8000-000000000020',
  scope,
  repoIds: ['00000000-0000-4000-8000-000000000030'],
  lifecycle: 'ready',
  version: 1,
} as const
const session = {
  id: '00000000-0000-4000-8000-000000000040',
  scope,
  projectId: project.id,
  repoId: project.repoIds[0],
  worktreeId: '00000000-0000-4000-8000-000000000050',
  displayName: 'Foundation',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
} as const

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** Runs `change` while another connection holds the store's write lock, so the write is refused. */
function whileLocked(dataDir: string, change: () => unknown): void {
  const directory = join(dataDir, 'dev-runtime', 'project-session')
  const name = readdirSync(directory).find((entry) => entry.endsWith('.sqlite3'))!
  const other = new Database(join(directory, name))
  try {
    other.exec('BEGIN IMMEDIATE')
    expect(change).toThrow()
    other.exec('ROLLBACK')
  } finally {
    other.close()
  }
}

test('a session change the store refused did not happen, and can be tried again', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-refused-'))
  folders.push(dataDir)
  const released: string[] = []
  const open = () =>
    registerProjectSessionRuntime({
      authority: { registerCommandProvider() {} },
      dataDir,
      scope,
      releaseSessionTerminals: async (id: string) => {
        released.push(id)
      },
    })
  const run = (runtime: ProjectSessionRuntime, operation: DevOperation, body: object) =>
    runtime.providers[operation]!({ scope, operation, body } as DevCommand)
  const runtime = open()
  runtime.upsertProject(project)
  runtime.upsertSession(session)
  const target = { runtimeSessionId: session.id, expectedGeneration: 1 }

  whileLocked(dataDir, () => run(runtime, 'dev.session.archive', target))
  whileLocked(dataDir, () =>
    run(runtime, 'dev.session.rename', { ...target, displayName: 'Refused' })
  )
  expect(runtime.getSession(session.id)).toEqual(session)
  expect(released).toEqual([])

  // The next write brings none of it along.
  runtime.upsertProject({ ...project, version: 2 })
  expect(open().getSession(session.id)).toEqual(session)

  // The retry archives, and ends the terminals this time.
  await run(runtime, 'dev.session.archive', target)
  expect(released).toEqual([session.id])
  expect(open().getSession(session.id)).toMatchObject({ archived: true, displayName: 'Foundation' })
})
