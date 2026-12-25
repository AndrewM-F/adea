import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { DevAuthorityError } from '../shell/src/dev-runtime/authority'
import { createDurableSqliteStore } from '../shell/src/dev-runtime/host-store'
import { goodCopyPath, keepGoodCopy } from '../shell/src/store-good-copy'
import { takeBroughtBackStore } from '../shell/src/dev-runtime/project-session/store-file'
import {
  registerProjectSessionRuntime,
  sessionCreateExecutionMode,
  type ProjectSessionRuntime,
} from '../shell/src/dev-runtime/project-session/register'
import {
  decodeRuntimeSession,
  type ArchiveRecord,
  type DevCommand,
  type Project,
  type RuntimeSession,
  type RuntimeSessionWork,
  type Scope,
} from '../../../packages/types/src/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const otherScope: Scope = { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' }

const project: Project = {
  id: '00000000-0000-4000-8000-000000000020',
  scope,
  repoIds: ['00000000-0000-4000-8000-000000000030'],
  lifecycle: 'ready',
  version: 1,
}
const session: RuntimeSession = {
  id: '00000000-0000-4000-8000-000000000040',
  scope,
  projectId: project.id,
  repoId: project.repoIds[0]!,
  worktreeId: '00000000-0000-4000-8000-000000000050',
  displayName: 'Foundation',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
}

function seedRuntime(dataDir: string): ProjectSessionRuntime {
  const runtime = registerProjectSessionRuntime({
    authority: { registerCommandProvider() {} },
    dataDir,
    scope,
  })
  runtime.upsertProject(project)
  runtime.upsertSession(session)
  return runtime
}

function authorityFile(dataDir: string): string {
  const directory = join(dataDir, 'dev-runtime', 'project-session')
  const name = readdirSync(directory).find(
    (entry) => entry.startsWith('authority-v2-') && entry.endsWith('.sqlite3')
  )
  if (!name) throw new Error('scoped v2 authority SQLite file was not created')
  return join(directory, name)
}

function provider(
  runtime: ProjectSessionRuntime,
  operation: keyof ProjectSessionRuntime['providers'] & string
): (command: DevCommand) => unknown {
  const handler = runtime.providers[operation as DevCommand['operation']]
  if (!handler) throw new Error(`provider missing for ${operation}`)
  return handler
}

function command(
  body: unknown,
  commandScope: Scope = scope,
  overrides: Partial<DevCommand> = {}
): DevCommand {
  return {
    schemaVersion: 1,
    operation: 'dev.session.list',
    requestId: 'test-request',
    nonce: 'test-nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope: commandScope,
    capabilities: ['dev.session.read'],
    body,
    ...overrides,
  } as DevCommand
}

function expectCode(run: () => unknown, code: DevAuthorityError['code']) {
  try {
    run()
  } catch (error) {
    if (error instanceof DevAuthorityError) {
      expect(error.code).toBe(code)
      return
    }
    // Resource-binding refusals are plain DevError-shaped objects, which the
    // channel surfaces verbatim; assert them by the same contract code.
    const candidate = error as { code?: unknown }
    if (candidate && typeof candidate === 'object' && candidate.code === code) return
    throw error
  }
  throw new Error(`expected DevAuthorityError ${code}`)
}

describe('project/session authority store', () => {
  test('dev.session.list returns deterministic bounded cursor pages', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      runtime.upsertSession({ ...session, id: '00000000-0000-4000-8000-000000000043' })
      runtime.upsertSession({ ...session, id: '00000000-0000-4000-8000-000000000041' })
      runtime.upsertSession({ ...session, id: '00000000-0000-4000-8000-000000000042' })
      runtime.upsertSession({
        ...session,
        archived: true,
        id: '00000000-0000-4000-8000-000000000044',
        worktreeId: '00000000-0000-4000-8000-000000000051',
      })
      const list = provider(runtime, 'dev.session.list')

      const filters = { archived: false, worktreeId: session.worktreeId }
      const first = list(command({ ...filters, limit: 2 })) as {
        items: RuntimeSession[]
        nextCursor?: string
      }
      expect(first.items.map((entry) => entry.id)).toEqual([
        session.id,
        '00000000-0000-4000-8000-000000000041',
      ])
      expect(first.nextCursor).toBe('00000000-0000-4000-8000-000000000041')

      const second = list(command({ ...filters, cursor: first.nextCursor, limit: 2 })) as {
        items: RuntimeSession[]
        nextCursor?: string
      }
      expect(second.items.map((entry) => entry.id)).toEqual([
        '00000000-0000-4000-8000-000000000042',
        '00000000-0000-4000-8000-000000000043',
      ])
      expect(second.nextCursor).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('project bindings, sessions, and archive records survive a process restart without fixtures', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      const archiveReply = provider(
        first,
        'dev.session.archive'
      )(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          reason: 'owner request',
        })
      ) as ArchiveRecord
      expect(archiveReply.state).toBe('archived')

      // A brand-new register over the same data directory simulates a restart.
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(
        (provider(restarted, 'dev.project.get')(command({ projectId: project.id })) as Project).id
      ).toBe(project.id)
      const restartedSession = provider(
        restarted,
        'dev.session.get'
      )(
        command({
          runtimeSessionId: session.id,
        })
      ) as RuntimeSession
      expect(restartedSession.archived).toBe(true)
      expect(restartedSession.version).toBe(session.version + 1)
      const archivedList = provider(
        restarted,
        'dev.session.list'
      )(
        command({
          archived: true,
        })
      ) as { items: RuntimeSession[] }
      expect(archivedList.items.map((entry) => entry.id)).toEqual([session.id])
      expect(restarted.archiveRecords().map((record) => record.id)).toEqual([archiveReply.id])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('archive persists the durable record and unarchive appends a restored record across restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      provider(
        first,
        'dev.session.archive'
      )(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
        })
      )
      const restored = provider(
        first,
        'dev.session.unarchive'
      )(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
        })
      ) as ArchiveRecord
      expect(restored.state).toBe('restored')
      expect(restored.restoredAt).toBeString()

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.session.get'
      )(
        command({
          runtimeSessionId: session.id,
        })
      ) as RuntimeSession
      expect(persisted.archived).toBe(false)
      const records = restarted.archiveRecords()
      expect(records.map((record) => record.state)).toEqual(['archived', 'restored'])
      expect(records[0]!.runtimeSessionId).toBe(session.id)
      expect(records[0]!.worktreeId).toBe(session.worktreeId)
      expect(records[1]!.restoredAt).toBeString()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // #336 Q18/Q32: deleting a Sandbox session left its sandbox, remote and refs behind. Delete now
  // removes the session's own environment first, and keeps the session when that fails.
  test('delete removes a session environment first and keeps the session when that fails', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const removed: string[] = []
      const restored: string[] = []
      let refuse = true
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        removeSessionEnvironment: (entry) =>
          entry.executionMode === 'sandbox'
            ? refuse
              ? Promise.reject(new Error('Docker Sandboxes did not answer'))
              : Promise.resolve(void removed.push(entry.id))
            : undefined,
        restoreSessionEnvironment: (entry) => Promise.resolve(void restored.push(entry.id)),
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, executionMode: 'sandbox' })
      const body = { runtimeSessionId: session.id, expectedGeneration: session.generation }
      provider(runtime, 'dev.session.archive')(command(body))
      await provider(runtime, 'dev.session.unarchive')(command(body))
      expect(restored).toEqual([session.id])
      provider(runtime, 'dev.session.archive')(command(body))
      const remove = provider(runtime, 'dev.session.delete')
      await expect(Promise.resolve(remove(command(body)))).rejects.toMatchObject({
        code: 'invalid_state',
      })
      expect(
        provider(runtime, 'dev.session.get')(command({ runtimeSessionId: session.id }))
      ).toBeDefined()
      refuse = false
      const deleted = (await remove(command(body))) as RuntimeSession
      expect(deleted.id).toBe(session.id)
      expect(removed).toEqual([session.id])
      expectCode(
        () => provider(runtime, 'dev.session.get')(command({ runtimeSessionId: session.id })),
        'not_found'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a session being deleted is deleted once and cannot be restored meanwhile', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const removing = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      let removals = 0
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        removeSessionEnvironment: () => removing[removals++]!.promise,
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, executionMode: 'worktree' })
      const body = { runtimeSessionId: session.id, expectedGeneration: session.generation }
      provider(runtime, 'dev.session.archive')(command(body))
      const remove = () => Promise.resolve(provider(runtime, 'dev.session.delete')(command(body)))
      const restore = () => provider(runtime, 'dev.session.unarchive')(command(body))
      const failing = remove()
      expectCode(restore, 'invalid_state')
      removing[0]!.reject(new Error('it is locked'))
      await expect(failing).rejects.toMatchObject({ code: 'invalid_state' })
      // The delete that failed is over: the session can be restored, or deleted again.
      restore()
      provider(runtime, 'dev.session.archive')(command(body))
      const both = [remove(), remove()]
      removing[1]!.resolve()
      expect((await Promise.all(both)).map((entry) => (entry as RuntimeSession).id)).toEqual([
        session.id,
        session.id,
      ])
      expect(removals).toBe(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('delete removes an archived session and its archive records for good', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const remove = provider(runtime, 'dev.session.delete')
      // A live session is archived first: delete never stops a running one.
      expectCode(
        () => remove(command({ runtimeSessionId: session.id, expectedGeneration: 1 })),
        'invalid_state'
      )
      provider(
        runtime,
        'dev.session.archive'
      )(command({ runtimeSessionId: session.id, expectedGeneration: session.generation }))
      // The archive list dates each archived session from its archive record.
      const listed = provider(runtime, 'dev.session.list')(command({ archived: true })) as {
        items: RuntimeSession[]
      }
      expect(listed.items.map((entry) => entry.id)).toEqual([session.id])
      expect(listed.items[0]!.archivedAt).toBe(runtime.archiveRecords()[0]!.archivedAt)
      expectCode(
        () => remove(command({ runtimeSessionId: session.id, expectedGeneration: 99 })),
        'stale_generation'
      )
      const deleted = remove(
        command({ runtimeSessionId: session.id, expectedGeneration: session.generation })
      ) as RuntimeSession
      expect(deleted.id).toBe(session.id)
      expect(runtime.archiveRecords()).toEqual([])
      expectCode(
        () => provider(runtime, 'dev.session.get')(command({ runtimeSessionId: session.id })),
        'not_found'
      )
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expectCode(
        () => provider(restarted, 'dev.session.get')(command({ runtimeSessionId: session.id })),
        'not_found'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('rename sets the display name, survives a restart, and refuses a stale or blank name', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const rename = provider(runtime, 'dev.session.rename')
      const renamed = rename(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          displayName: '  Fix   the sidebar ',
        })
      ) as RuntimeSession
      // Whitespace is collapsed; the version moves, the generation (input authority) does not.
      expect(renamed.displayName).toBe('Fix the sidebar')
      expect(renamed.generation).toBe(session.generation)
      expect(renamed.version).toBe(session.version + 1)
      // The same name again is a no-op, not a second version.
      const again = rename(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          displayName: 'Fix the sidebar',
        })
      ) as RuntimeSession
      expect(again.version).toBe(renamed.version)

      expectCode(
        () =>
          rename(
            command({
              runtimeSessionId: session.id,
              expectedGeneration: session.generation + 1,
              displayName: 'Other',
            })
          ),
        'stale_generation'
      )
      expectCode(
        () =>
          rename(
            command({
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              displayName: '   ',
            })
          ),
        'invalid_state'
      )
      expectCode(
        () =>
          rename(
            command(
              {
                runtimeSessionId: session.id,
                expectedGeneration: session.generation,
                displayName: 'Other',
              },
              otherScope
            )
          ),
        'unauthorized'
      )

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.session.get'
      )(command({ runtimeSessionId: session.id })) as RuntimeSession
      expect(persisted.displayName).toBe('Fix the sidebar')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('archive and unarchive enforce scope, existence, generation, and state', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const archive = provider(runtime, 'dev.session.archive')
      const unarchive = provider(runtime, 'dev.session.unarchive')
      const unknownId = '00000000-0000-4000-8000-0000000000ff'
      expectCode(
        () => archive(command({ runtimeSessionId: session.id, expectedGeneration: 1 }, otherScope)),
        'unauthorized'
      )
      expectCode(
        () => archive(command({ runtimeSessionId: unknownId, expectedGeneration: 1 })),
        'not_found'
      )
      expectCode(
        () => unarchive(command({ runtimeSessionId: unknownId, expectedGeneration: 1 })),
        'not_found'
      )
      // The session exists and is live: unarchiving it violates the state machine.
      expectCode(
        () => unarchive(command({ runtimeSessionId: session.id, expectedGeneration: 1 })),
        'invalid_state'
      )
      // A generation the session never reached is refused.
      const next = { ...session, generation: session.generation + 1, version: session.version + 1 }
      runtime.upsertSession(next)
      expectCode(
        () =>
          archive(
            command({ runtimeSessionId: session.id, expectedGeneration: next.generation + 1 })
          ),
        'stale_generation'
      )
      expectCode(
        () => archive(command({ runtimeSessionId: session.id, expectedGeneration: 0 })),
        'stale_generation'
      )
      archive(command({ runtimeSessionId: session.id, expectedGeneration: next.generation }))
      expectCode(
        () =>
          archive(command({ runtimeSessionId: session.id, expectedGeneration: next.generation })),
        'invalid_state'
      )
      // Restore the session so the archive count assertions stay independent.
      const unarchived = unarchive(
        command({ runtimeSessionId: session.id, expectedGeneration: next.generation })
      ) as ArchiveRecord
      expect(unarchived.state).toBe('restored')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('dev.session.create validates the project and repository binding and persists across restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      const create = provider(first, 'dev.session.create')
      const created = create(
        command({
          projectId: project.id,
          repoId: project.repoIds[0]!,
          worktreeId: '00000000-0000-4000-8000-000000000051',
        })
      ) as RuntimeSession
      expect(created.lifecycle).toBe('preparing')
      expect(created.archived).toBe(false)
      expect(created.generation).toBe(1)
      expect(created.version).toBe(1)
      expect(created.scope).toEqual(scope)

      expectCode(
        () =>
          create(
            command({
              projectId: '00000000-0000-4000-8000-0000000000ff',
              repoId: project.repoIds[0]!,
              worktreeId: '00000000-0000-4000-8000-000000000051',
            })
          ),
        'not_found'
      )
      expectCode(
        () =>
          create(
            command({
              projectId: project.id,
              repoId: '00000000-0000-4000-8000-0000000000ff',
              worktreeId: '00000000-0000-4000-8000-000000000051',
            })
          ),
        'identity_mismatch'
      )
      expectCode(
        () =>
          create(
            command(
              { projectId: project.id, repoId: project.repoIds[0]!, worktreeId: 'w' },
              otherScope
            )
          ),
        'unauthorized'
      )

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.session.get'
      )(
        command({
          runtimeSessionId: created.id,
        })
      ) as RuntimeSession
      expect(persisted.id).toBe(created.id)
      expect(persisted.worktreeId).toBe('00000000-0000-4000-8000-000000000051')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a session starts with no activity and keeps the first activity it has, across restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      const created = provider(
        first,
        'dev.session.create'
      )(
        command({
          projectId: project.id,
          repoId: project.repoIds[0]!,
          worktreeId: '00000000-0000-4000-8000-000000000051',
        })
      ) as RuntimeSession
      expect(created.hasActivity).toBe(false)
      first.markSessionActive(created.id)
      const marked = first.getSession(created.id)!
      expect(marked.hasActivity).toBe(true)
      // Neither the generation nor the version moves, so nothing bound to them goes stale.
      expect(marked.generation).toBe(created.generation)
      expect(marked.version).toBe(created.version)
      // A sibling writing back the copy it read before the activity does not clear it.
      first.upsertSession({ ...created, generation: 2, version: 2 })
      expect(first.getSession(created.id)!.hasActivity).toBe(true)
      expect(first.getSession(created.id)!.generation).toBe(2)
      // Unknown sessions are ignored.
      first.markSessionActive('00000000-0000-4000-8000-0000000000ee')

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.session.get'
      )(command({ runtimeSessionId: created.id })) as RuntimeSession
      expect(persisted.hasActivity).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Andrew, Dec 4: "Be strict on what we save." The archive list holds only sessions an agent was
  // prompted in; an empty one archived by any path is deleted when the list loads.
  // #336 Q18: Archive on an empty Sandbox session archived it, then deleted it 12 s later with
  // its sandbox, remote and refs. Archiving keeps a Sandbox session, and the archive list never
  // clears one: only Delete on the archive shelf removes its sandbox.
  test('an archived Sandbox session is kept and its environment is never removed', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const removed: string[] = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        removeSessionEnvironment: (entry) => Promise.resolve(void removed.push(entry.id)),
        sessionBranch: (entry) =>
          entry.executionMode === 'sandbox' ? 'adea/brave-otter' : undefined,
      })
      runtime.upsertProject(project)
      const sandboxed = { ...session, executionMode: 'sandbox' as const, hasActivity: false }
      runtime.upsertSession(sandboxed)
      provider(
        runtime,
        'dev.session.archive'
      )(command({ runtimeSessionId: session.id, expectedGeneration: session.generation }))
      const listed = provider(runtime, 'dev.session.list')(command({ archived: true })) as {
        items: RuntimeSession[]
      }
      expect(listed.items.map((entry) => entry.id)).toEqual([session.id])
      // Its row names its own guest branch, not the main checkout's (#336 Ubuntu run).
      expect(listed.items[0]?.branch).toBe('adea/brave-otter')
      expect(decodeRuntimeSession(listed.items[0])).toBeTruthy()
      expect(runtime.getSession(session.id)?.archived).toBe(true)
      expect(removed).toEqual([])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // #336 Q18: the delete confirmation reads a Sandbox session's guest work first.
  test('dev.session.get with includeWork adds the work of the session environment', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      let reads = 0
      let answer: Promise<RuntimeSessionWork> = Promise.resolve({
        state: 'read',
        uncommitted: 2,
        untracked: 1,
        commits: 0,
      })
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        readSessionWork: (entry) => {
          if (entry.executionMode !== 'sandbox') return undefined
          reads += 1
          return answer
        },
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, executionMode: 'sandbox' as const })
      const get = provider(runtime, 'dev.session.get')
      expect(
        ((await get(command({ runtimeSessionId: session.id }))) as RuntimeSession).work
      ).toBeUndefined()
      expect(reads).toBe(0)
      const read = (await get(
        command({ runtimeSessionId: session.id, includeWork: true })
      )) as RuntimeSession
      expect(read.work).toEqual({ state: 'read', uncommitted: 2, untracked: 1, commits: 0 })
      expect(decodeRuntimeSession(read)).toBeTruthy()
      answer = Promise.reject(new Error('sbx not answering'))
      const failed = (await get(
        command({ runtimeSessionId: session.id, includeWork: true })
      )) as RuntimeSession
      expect(failed.work).toEqual({ state: 'unknown' })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // #336 Q32 (omarchy): an archived Worktree session went with the empty ones while its dirty
  // worktree stayed. Its worktree outlives the archive, so the record is never cleared either.
  test('the archive list never clears a Worktree session, prompted or not', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, executionMode: 'worktree' as const, hasActivity: false })
      provider(
        runtime,
        'dev.session.archive'
      )(command({ runtimeSessionId: session.id, expectedGeneration: session.generation }))
      const listed = provider(runtime, 'dev.session.list')(command({ archived: true })) as {
        items: RuntimeSession[]
      }
      expect(listed.items.map((entry) => entry.id)).toEqual([session.id])
      expect(runtime.getSession(session.id)?.archived).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('the archive list clears archived sessions no agent was prompted in, for good', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const published: { kind: string; runtimeSessionId: string }[] = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        publish: (_event, payload) =>
          published.push(payload as { kind: string; runtimeSessionId: string }),
      })
      runtime.upsertProject(project)
      const prompted = { ...session, id: '00000000-0000-4000-8000-000000000041', hasActivity: true }
      const empty = { ...session, id: '00000000-0000-4000-8000-000000000042', hasActivity: false }
      const live = { ...session, id: '00000000-0000-4000-8000-000000000043', hasActivity: false }
      // `session` has no record at all (an older host): it is kept.
      for (const entry of [session, prompted, empty, live]) runtime.upsertSession(entry)
      const archive = provider(runtime, 'dev.session.archive')
      for (const entry of [session, prompted, empty])
        archive(command({ runtimeSessionId: entry.id, expectedGeneration: entry.generation }))
      published.length = 0

      const listed = provider(runtime, 'dev.session.list')(command({ archived: true })) as {
        items: RuntimeSession[]
      }
      expect(listed.items.map((entry) => entry.id)).toEqual([session.id, prompted.id])
      expectCode(
        () => provider(runtime, 'dev.session.get')(command({ runtimeSessionId: empty.id })),
        'not_found'
      )
      expect(runtime.archiveRecords().map((entry) => entry.runtimeSessionId)).toEqual([
        session.id,
        prompted.id,
      ])
      expect(published).toEqual([
        expect.objectContaining({ kind: 'session.deleted', runtimeSessionId: empty.id }),
      ])
      // A live session is never touched: only closing it decides.
      expect(runtime.getSession(live.id)?.archived).toBe(false)
      // A second load has nothing left to clear.
      provider(runtime, 'dev.session.list')(command({ archived: true }))
      expect(published).toHaveLength(1)

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(restarted.getSession(empty.id)).toBeUndefined()
      expect(restarted.getSession(prompted.id)?.archived).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('dev.session.create replays one canonical session for the same key across restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      const body = {
        projectId: project.id,
        repoId: project.repoIds[0]!,
        worktreeId: '00000000-0000-4000-8000-000000000051',
      }
      const keyed = (input: typeof body) =>
        ({
          ...command(input),
          idempotencyKey: 'chat-create-1',
        }) as DevCommand
      const created = provider(first, 'dev.session.create')(keyed(body)) as RuntimeSession
      expect((provider(first, 'dev.session.create')(keyed(body)) as RuntimeSession).id).toBe(
        created.id
      )

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect((provider(restarted, 'dev.session.create')(keyed(body)) as RuntimeSession).id).toBe(
        created.id
      )
      const sessions = provider(restarted, 'dev.session.list')(command({})) as {
        items: RuntimeSession[]
      }
      expect(sessions.items.filter((entry) => entry.worktreeId === body.worktreeId)).toHaveLength(1)
      expectCode(
        () =>
          provider(
            restarted,
            'dev.session.create'
          )(keyed({ ...body, worktreeId: '00000000-0000-4000-8000-000000000052' })),
        'idempotency_conflict'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a change that could not be saved is neither listed nor answered to a retry as done', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const create = () =>
        provider(
          runtime,
          'dev.session.create'
        )({
          ...command({
            projectId: project.id,
            repoId: project.repoIds[0]!,
            worktreeId: '00000000-0000-4000-8000-000000000051',
          }),
          idempotencyKey: 'chat-create-unsaved',
        } as DevCommand) as RuntimeSession
      const sessionIds = (from: ProjectSessionRuntime) =>
        (provider(from, 'dev.session.list')(command({})) as { items: RuntimeSession[] }).items.map(
          (entry) => entry.id
        )

      const db = new Database(authorityFile(dataDir))
      db.run(
        "CREATE TRIGGER refuse_saves BEFORE UPDATE ON durable_store_records BEGIN SELECT RAISE(ABORT, 'refused'); END"
      )
      expect(create).toThrow()
      expect(sessionIds(runtime)).toEqual([session.id])
      db.run('DROP TRIGGER refuse_saves')
      db.close()

      const created = create()
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(sessionIds(restarted).toSorted()).toEqual([session.id, created.id].toSorted())
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('dev.session.create forgets a key after the seven-day replay window', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const first = seedRuntime(dataDir)
      const body = {
        projectId: project.id,
        repoId: project.repoIds[0]!,
        worktreeId: '00000000-0000-4000-8000-000000000051',
      }
      const keyed = (input: typeof body) =>
        ({
          ...command(input),
          idempotencyKey: 'expired-chat-create',
        }) as DevCommand
      const created = provider(first, 'dev.session.create')(keyed(body)) as RuntimeSession
      const storeFile = authorityFile(dataDir)
      const db = new Database(storeFile)
      try {
        const row = db.query('SELECT payload FROM durable_store_records WHERE id = 1').get() as {
          payload: string
        }
        const records = JSON.parse(row.payload) as Array<{
          sessionCreates?: Array<Record<string, unknown>>
        }>
        records[0]!.sessionCreates![0]!.createdAt = '2020-01-01T00:00:00.000Z'
        db.query('UPDATE durable_store_records SET payload = ? WHERE id = 1').run(
          JSON.stringify(records)
        )
      } finally {
        db.close()
      }

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const recreated = provider(restarted, 'dev.session.create')(keyed(body)) as RuntimeSession
      expect(recreated.id).not.toBe(created.id)
      const sessions = provider(restarted, 'dev.session.list')(command({})) as {
        items: RuntimeSession[]
      }
      expect(sessions.items.filter((entry) => entry.worktreeId === body.worktreeId)).toHaveLength(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('upserts are the canonical write path: stale versions and lower generations are rejected', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      expectCode(() => runtime.upsertSession(session), 'stale_version')
      expectCode(
        () => runtime.upsertSession({ ...session, version: session.version + 1, generation: 0 }),
        'stale_generation'
      )
      runtime.upsertSession({ ...session, version: session.version + 1 })
      expectCode(() => runtime.upsertProject(project), 'stale_version')
      // A foreign-scope write is rejected instead of silently dropped.
      expectCode(
        () =>
          runtime.upsertSession({ ...session, scope: otherScope, version: session.version + 2 }),
        'unauthorized'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a corrupted authority store fails closed and retains the unread file', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      seedRuntime(dataDir)
      const storeFile = authorityFile(dataDir)
      writeFileSync(storeFile, '{not sqlite', { mode: 0o600 })
      expectCode(
        () =>
          registerProjectSessionRuntime({
            authority: { registerCommandProvider() {} },
            dataDir,
            scope,
          }),
        'corrupt_state'
      )
      // The unread bytes are retained beside the store for export/recovery.
      const retained = readdirSync(join(storeFile, '..')).filter(
        (name) =>
          name.startsWith(`${basename(storeFile)}.corrupt-`) &&
          !name.endsWith('-wal') &&
          !name.endsWith('-shm')
      )
      expect(retained.length).toBeGreaterThan(0)
      expect(readFileSync(join(storeFile, '..', retained[0]!), 'utf8')).toBe('{not sqlite')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a damaged store is brought back from its good copy, and told once', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    const open = () =>
      registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
    const sessions = (runtime: ProjectSessionRuntime) =>
      (
        provider(runtime, 'dev.session.list')(command({})) as {
          items: RuntimeSession[]
        }
      ).items.map(({ id }) => id)
    try {
      const before = sessions(seedRuntime(dataDir))
      const storeFile = authorityFile(dataDir)
      expect(await keepGoodCopy(storeFile, 0)).toBe(true)
      takeBroughtBackStore()
      for (const damage of ['{not sqlite', undefined]) {
        // Damaged, and gone with only its ledger left.
        if (damage) writeFileSync(storeFile, damage)
        else for (const suffix of ['', '-wal', '-shm']) rmSync(storeFile + suffix, { force: true })
        expect(sessions(open())).toEqual(before)
        const told = takeBroughtBackStore() as { kept: string; copyFrom: string }
        if (damage) expect(readFileSync(told.kept, 'utf8')).toBe(damage)
        expect(Date.parse(told.copyFrom)).toBeGreaterThan(Date.now() - 60_000)
        expect(takeBroughtBackStore()).toBeUndefined()
      }
      // A copy that does not read either leaves the damaged store where it was, refused.
      writeFileSync(storeFile, '{not sqlite')
      writeFileSync(goodCopyPath(storeFile), 'nor is this')
      expectCode(open, 'corrupt_state')
      expect(readFileSync(storeFile, 'utf8')).toBe('{not sqlite')
      expect(takeBroughtBackStore()).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a damaged session row hides that session only, and stays as it is', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    const open = () =>
      registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
    const rowOf = (id: string) => {
      const database = new Database(authorityFile(dataDir))
      try {
        return database.query('SELECT payload FROM durable_store_items WHERE id = ?').get(id)
      } finally {
        database.close()
      }
    }
    try {
      seedRuntime(dataDir)
      const runtime = open()
      const listed = (from: ProjectSessionRuntime) =>
        (provider(from, 'dev.session.list')(command({})) as { items: RuntimeSession[] }).items
      const lost = { ...session, id: '00000000-0000-4000-8000-0000000000f1' }
      const unknown = { ...session, id: '00000000-0000-4000-8000-0000000000f2' }
      runtime.upsertSession(lost)
      runtime.upsertSession(unknown)
      const database = new Database(authorityFile(dataDir))
      const damage = database.query('UPDATE durable_store_items SET payload = ? WHERE id = ?')
      damage.run('{"id":"0000', lost.id)
      damage.run(JSON.stringify({ ...unknown, lifecycle: 'from_later' }), unknown.id)
      database.close()

      const reopened = open()
      expect(listed(reopened).map((entry) => entry.id)).toEqual([session.id])
      reopened.upsertSession({ ...session, version: session.version + 1 })
      expect(listed(open())).toHaveLength(1)
      expect(rowOf(lost.id)).toEqual({ payload: '{"id":"0000' })
      expect(rowOf(unknown.id)).toEqual({
        payload: JSON.stringify({ ...unknown, lifecycle: 'from_later' }),
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a store of a newer version says to update', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      seedRuntime(dataDir)
      const file = authorityFile(dataDir)
      const ledgerFile = `${file}.migration.json`
      const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8')) as object
      writeFileSync(ledgerFile, JSON.stringify({ ...ledger, schemaVersion: 99 }))
      expect(() =>
        registerProjectSessionRuntime({
          authority: { registerCommandProvider() {} },
          dataDir,
          scope,
        })
      ).toThrow(/newer version of Adea; update Adea to use it \(unsupported_version\)/)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a stored record for a foreign scope fails closed instead of rendering for the wrong node', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      seedRuntime(dataDir)
      const storeFile = authorityFile(dataDir)
      const database = new Database(storeFile)
      const payload = JSON.parse(
        (
          database.query('SELECT payload FROM durable_store_records WHERE id = 1').get() as {
            payload: string
          }
        ).payload
      ) as Array<Record<string, unknown>>
      payload[0] = {
        ...(payload[0] as { scope: Scope }),
        scope: otherScope,
      }
      database
        .query('UPDATE durable_store_records SET payload = ? WHERE id = 1')
        .run(JSON.stringify(payload))
      database.close()
      expectCode(
        () =>
          registerProjectSessionRuntime({
            authority: { registerCommandProvider() {} },
            dataDir,
            scope,
          }),
        'corrupt_state'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Project update/archive/unbind carry a project resource binding whose
  // generation equals the record's optimistic version.
  function projectCommand(body: Record<string, unknown>, version: number): DevCommand {
    return {
      ...command(body),
      capabilities: ['dev.project.manage'],
      resource: {
        kind: 'project',
        id: (body.projectId as string) ?? project.id,
        generation: version,
      },
    } as DevCommand
  }

  test('dev.project.update patches binding fields, refuses names and groups, and fences versions', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const update = provider(runtime, 'dev.project.update')

      // The cloud owns names and grouping: the strict body decoder refuses them.
      for (const patch of [{ name: 'Renamed' }, { groupIds: [] }])
        expect(() =>
          update(
            projectCommand(
              { projectId: project.id, expectedVersion: project.version, patch },
              project.version
            )
          )
        ).toThrow('unknown key')

      // Stale version and a wrong/missing resource binding refuse.
      expectCode(
        () =>
          update(
            projectCommand(
              { projectId: project.id, expectedVersion: 99, patch: { defaultBaseRef: 'late' } },
              99
            )
          ),
        'stale_version'
      )
      expectCode(
        () =>
          update({
            ...projectCommand(
              { projectId: project.id, expectedVersion: project.version, patch: {} },
              project.version
            ),
            resource: { kind: 'repository', id: project.id, generation: project.version },
          } as DevCommand),
        'identity_mismatch'
      )

      const updated = update(
        projectCommand(
          {
            projectId: project.id,
            expectedVersion: project.version,
            patch: { defaultBaseRef: 'refs/heads/main' },
          },
          project.version
        )
      ) as Project
      expect(updated.defaultBaseRef).toBe('refs/heads/main')
      expect(updated.version).toBe(project.version + 1)
      expect(updated).not.toHaveProperty('name')
      expect(updated).not.toHaveProperty('groupIds')

      // The update persists across a restart.
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.project.get'
      )(command({ projectId: project.id })) as Project
      expect(persisted.defaultBaseRef).toBe('refs/heads/main')
      expect(persisted.version).toBe(updated.version)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a project execution mode override is set, survives a restart, and clears with null (adea#325)', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const update = provider(runtime, 'dev.project.update')
      const set = update(
        projectCommand(
          {
            projectId: project.id,
            expectedVersion: project.version,
            patch: { executionMode: 'worktree' },
          },
          project.version
        )
      ) as Project
      expect(set.executionMode).toBe('worktree')
      expect(() =>
        update(
          projectCommand(
            {
              projectId: project.id,
              expectedVersion: set.version,
              patch: { executionMode: 'remote' },
            },
            set.version
          )
        )
      ).toThrow()

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.project.get'
      )(command({ projectId: project.id })) as Project
      expect(persisted.executionMode).toBe('worktree')

      const cleared = provider(
        restarted,
        'dev.project.update'
      )(
        projectCommand(
          { projectId: project.id, expectedVersion: set.version, patch: { executionMode: null } },
          set.version
        )
      ) as Project
      expect(cleared).not.toHaveProperty('executionMode')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("a new session's mode is what its checkout proves, and a mismatch or Sandbox is refused", () => {
    expect(sessionCreateExecutionMode(undefined, 'primary')).toBe('local')
    expect(sessionCreateExecutionMode(undefined, 'managed')).toBe('worktree')
    expect(sessionCreateExecutionMode('worktree', 'external')).toBe('worktree')
    expect(sessionCreateExecutionMode('local', undefined)).toBe('local')
    expect(sessionCreateExecutionMode(undefined, undefined)).toBeUndefined()
    expectCode(() => sessionCreateExecutionMode('local', 'managed'), 'identity_mismatch')
    expectCode(() => sessionCreateExecutionMode('sandbox', undefined), 'capability_unavailable')

    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        validateSessionCreation: () => ({ worktreeKind: 'primary' }),
      })
      runtime.upsertProject(project)
      const created = provider(
        runtime,
        'dev.session.create'
      )(
        command({
          projectId: project.id,
          repoId: project.repoIds[0]!,
          worktreeId: '00000000-0000-4000-8000-000000000052',
        })
      ) as RuntimeSession
      expect(created.executionMode).toBe('local')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a Sandbox session is created only when the provider is ready, from the main checkout', async () => {
    // Without a Sandbox provider, and from a worktree, it is refused; with one it is Sandbox.
    expectCode(() => sessionCreateExecutionMode('sandbox', 'primary'), 'capability_unavailable')
    expectCode(() => sessionCreateExecutionMode('sandbox', 'managed', true), 'identity_mismatch')
    expect(sessionCreateExecutionMode('sandbox', 'primary', true)).toBe('sandbox')

    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      let readiness: 'ready' | 'signed_out' = 'signed_out'
      const started: string[] = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        validateSessionCreation: () => ({ worktreeKind: 'primary' }),
        sandbox: () => ({
          async assertReady() {
            if (readiness !== 'ready')
              throw {
                code: 'capability_unavailable',
                retryable: false,
                message: 'Sign in to Docker with sbx login.',
              }
          },
          start: (created) => void started.push(created.id),
        }),
      })
      runtime.upsertProject(project)
      const create = (key: string) =>
        provider(
          runtime,
          'dev.session.create'
        )(
          command(
            {
              projectId: project.id,
              repoId: project.repoIds[0]!,
              worktreeId: '00000000-0000-4000-8000-000000000052',
              executionMode: 'sandbox',
            },
            scope,
            { idempotencyKey: key }
          )
        ) as Promise<RuntimeSession>
      // Not ready: the capability's own state, and no session (no Local one instead).
      await expect(create('sandbox-1')).rejects.toMatchObject({
        code: 'capability_unavailable',
        message: 'Sign in to Docker with sbx login.',
      })
      const listed = () =>
        (
          provider(runtime, 'dev.session.list')(command({})) as { items: RuntimeSession[] }
        ).items.filter((entry) => entry.projectId === project.id)
      expect(listed()).toEqual([])
      expect(started).toEqual([])

      readiness = 'ready'
      const created = await create('sandbox-2')
      expect(created.executionMode).toBe('sandbox')
      expect(created.worktreeId).toBe('00000000-0000-4000-8000-000000000052')
      expect(started).toEqual([created.id])
      expect(listed().map((entry) => entry.id)).toEqual([created.id])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a locked review (adea#452) is a Sandbox launch the host qualifies, and records its access', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      let qualified = false
      const asked: (string | undefined)[] = []
      const started: { id: string; access?: string }[] = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        validateSessionCreation: () => ({ worktreeKind: 'primary' }),
        sandbox: () => ({
          async assertReady(access) {
            asked.push(access)
            if (access === 'locked_read_only' && !qualified)
              throw {
                code: 'unsupported_capability',
                retryable: false,
                message: 'Locked review is not qualified on this computer yet.',
              }
          },
          start: (created) =>
            void started.push({
              id: created.id,
              ...(created.access ? { access: created.access } : {}),
            }),
        }),
      })
      runtime.upsertProject(project)
      const create = (key: string, body: Record<string, unknown>) =>
        Promise.resolve().then(
          () =>
            provider(
              runtime,
              'dev.session.create'
            )(
              command(
                {
                  projectId: project.id,
                  repoId: project.repoIds[0]!,
                  worktreeId: '00000000-0000-4000-8000-000000000052',
                  ...body,
                },
                scope,
                { idempotencyKey: key }
              )
            ) as Promise<RuntimeSession>
        )
      const listed = () =>
        (
          provider(runtime, 'dev.session.list')(command({})) as { items: RuntimeSession[] }
        ).items.filter((entry) => entry.projectId === project.id)
      // A folder or worktree cannot be locked: refused, with no unlocked session instead.
      await expect(
        create('locked-local', { executionMode: 'local', access: 'locked_read_only' })
      ).rejects.toMatchObject({
        code: 'unsupported_capability',
        message: 'Locked review runs in a Sandbox.',
      })
      await expect(
        create('locked-odd', { executionMode: 'sandbox', access: 'root' })
      ).rejects.toMatchObject({
        code: 'invalid_state',
      })
      // An unqualified host refuses the locked launch, and makes no session.
      await expect(
        create('locked-1', { executionMode: 'sandbox', access: 'locked_read_only' })
      ).rejects.toMatchObject({
        code: 'unsupported_capability',
        message: 'Locked review is not qualified on this computer yet.',
      })
      expect(listed()).toEqual([])
      expect(started).toEqual([])

      qualified = true
      const created = await create('locked-2', {
        executionMode: 'sandbox',
        access: 'locked_read_only',
      })
      expect(created).toMatchObject({ executionMode: 'sandbox', access: 'locked_read_only' })
      expect(started).toEqual([{ id: created.id, access: 'locked_read_only' }])
      expect(asked).toEqual([undefined, 'locked_read_only', 'locked_read_only'])
      // A plain Sandbox session records no access: it is a write session, as before.
      const plain = await create('plain', { executionMode: 'sandbox' })
      expect(plain.access).toBeUndefined()
      expect(asked.at(-1)).toBeUndefined()
      // The access is kept with the session across a restart of the register.
      const reloaded = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const stored = provider(
        reloaded,
        'dev.session.get'
      )(command({ runtimeSessionId: created.id })) as RuntimeSession
      expect(stored.access).toBe('locked_read_only')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a person closes a session whose generation moved on since the list read it', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      // A harness launch (or an input transfer) bumps the generation on the host; the sidebar still
      // holds generation 1 until its next projection read.
      runtime.upsertSession({ ...session, generation: 2, version: 2 })
      const renamed = provider(
        runtime,
        'dev.session.rename'
      )(
        command({
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          displayName: 'Eager Tern',
        })
      ) as RuntimeSession
      expect(renamed.displayName).toBe('Eager Tern')
      expect(renamed.generation).toBe(2)
      const archived = provider(
        runtime,
        'dev.session.archive'
      )(
        command({ runtimeSessionId: session.id, expectedGeneration: session.generation })
      ) as ArchiveRecord
      expect(archived.state).toBe('archived')
      const stored = provider(
        runtime,
        'dev.session.get'
      )(command({ runtimeSessionId: session.id })) as RuntimeSession
      expect(stored.archived).toBe(true)
      // Archive never changes who owns the session.
      expect(stored.generation).toBe(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('dev.project.archive refuses while sessions are live and flips lifecycle durably', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = seedRuntime(dataDir)
      const archive = provider(runtime, 'dev.project.archive')
      const sessionArchive = provider(runtime, 'dev.session.archive')

      // A live (non-archived, execution-state) session blocks archiving.
      expectCode(
        () =>
          archive(
            projectCommand(
              { projectId: project.id, expectedVersion: project.version, archived: true },
              project.version
            )
          ),
        'invalid_state'
      )

      // Archive the session, then the project flips to archived.
      sessionArchive(
        command({ runtimeSessionId: session.id, expectedGeneration: session.generation })
      )
      const archived = archive(
        projectCommand(
          { projectId: project.id, expectedVersion: project.version, archived: true },
          project.version
        )
      ) as Project
      expect(archived.lifecycle).toBe('archived')
      expect(archived.version).toBe(project.version + 1)

      // Re-archiving is invalid; a stale version refuses; unarchive restores.
      expectCode(
        () =>
          archive(
            projectCommand(
              { projectId: project.id, expectedVersion: archived.version, archived: true },
              archived.version
            )
          ),
        'invalid_state'
      )
      expectCode(
        () =>
          archive(
            projectCommand({ projectId: project.id, expectedVersion: 99, archived: false }, 99)
          ),
        'stale_version'
      )
      const restored = archive(
        projectCommand(
          { projectId: project.id, expectedVersion: archived.version, archived: false },
          archived.version
        )
      ) as Project
      expect(restored.lifecycle).toBe('ready')
      expect(restored.version).toBe(archived.version + 1)

      // The flip persists across a restart.
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const persisted = provider(
        restarted,
        'dev.project.get'
      )(command({ projectId: project.id })) as Project
      expect(persisted.lifecycle).toBe('ready')
      expect(persisted.version).toBe(restored.version)

      // An archived project is frozen for edits.
      const update = provider(restarted, 'dev.project.update')
      const restartedArchive = provider(restarted, 'dev.project.archive')
      const reArchived = restartedArchive(
        projectCommand(
          { projectId: project.id, expectedVersion: restored.version, archived: true },
          restored.version
        )
      ) as Project
      expectCode(
        () =>
          update(
            projectCommand(
              {
                projectId: project.id,
                expectedVersion: reArchived.version,
                patch: { defaultBaseRef: 'refs/heads/next' },
              },
              reArchived.version
            )
          ),
        'invalid_state'
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  function manageCommand(body: Record<string, unknown>): DevCommand {
    return { ...command(body), capabilities: ['dev.project.manage'] } as DevCommand
  }

  test('create and import bind the client-supplied cloud project id and refuse duplicates', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        resolveImportRoot: (rootBookmarkId) => ({ canonicalRoot: `/roots/${rootBookmarkId}` }),
      })
      const create = provider(runtime, 'dev.project.create')
      const importProject = provider(runtime, 'dev.project.import')
      const createdId = '00000000-0000-4000-8000-0000000000c1'
      const importedId = '00000000-0000-4000-8000-0000000000c2'

      const created = create(
        manageCommand({ projectId: createdId, repoIds: [], defaultBaseRef: 'main' })
      ) as Project
      expect(created).toEqual({
        id: createdId,
        scope,
        repoIds: [],
        defaultBaseRef: 'main',
        lifecycle: 'ready',
        version: 1,
      })
      const imported = importProject(
        manageCommand({ projectId: importedId, rootBookmarkId: 'bookmark-1' })
      ) as Project
      expect(imported.id).toBe(importedId)
      expect(imported.repos).toEqual([
        {
          repoId: imported.repoIds[0]!,
          rootBookmarkId: 'bookmark-1',
          canonicalRoot: '/roots/bookmark-1',
        },
      ])

      // A second binding for the same cloud project id is an identity
      // collision, whichever operation tries it.
      expectCode(
        () => create(manageCommand({ projectId: importedId, repoIds: [] })),
        'identity_mismatch'
      )
      expectCode(
        () => importProject(manageCommand({ projectId: createdId, rootBookmarkId: 'bookmark-2' })),
        'identity_mismatch'
      )
      // One authorized root binds once.
      expectCode(
        () =>
          importProject(
            manageCommand({
              projectId: '00000000-0000-4000-8000-0000000000c3',
              rootBookmarkId: 'bookmark-1',
            })
          ),
        'identity_mismatch'
      )
      // The id is an opaque lowercase UUID; anything else refuses.
      expectCode(
        () => create(manageCommand({ projectId: 'Not-A-UUID', repoIds: [] })),
        'identity_mismatch'
      )
      // Names and groups are not binding fields.
      expect(() =>
        create(manageCommand({ projectId: createdId, name: 'Adea', repoIds: [] }))
      ).toThrow('unknown key')
      expect(() =>
        importProject(
          manageCommand({ projectId: importedId, rootBookmarkId: 'bookmark-9', groupIds: [] })
        )
      ).toThrow('unknown key')
      expectCode(
        () =>
          create({
            ...manageCommand({ projectId: '00000000-0000-4000-8000-0000000000c4', repoIds: [] }),
            scope: otherScope,
          } as DevCommand),
        'unauthorized'
      )

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      const listed = provider(restarted, 'dev.project.list')(command({})) as { items: Project[] }
      expect(listed.items.map((entry) => entry.id)).toEqual([createdId, importedId])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('dev.project.unbind removes only the binding and refuses while sessions are live', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const repoRoot = join(dataDir, 'repo')
      mkdirSync(repoRoot)
      writeFileSync(join(repoRoot, 'README.md'), 'kept\n')
      const events: Array<{ event: string; payload: unknown }> = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        publish: (event, payload) => events.push({ event, payload }),
      })
      runtime.upsertProject({
        ...project,
        repos: [
          { repoId: project.repoIds[0]!, rootBookmarkId: 'bookmark-1', canonicalRoot: repoRoot },
        ],
      })
      runtime.upsertSession(session)
      const unbind = provider(runtime, 'dev.project.unbind')

      // A live session blocks unbinding, mirroring project archive.
      expectCode(
        () =>
          unbind(
            projectCommand(
              { projectId: project.id, expectedVersion: project.version },
              project.version
            )
          ),
        'invalid_state'
      )
      expectCode(
        () => unbind(projectCommand({ projectId: project.id, expectedVersion: 9 }, 9)),
        'stale_version'
      )
      expectCode(
        () =>
          unbind({
            ...projectCommand(
              { projectId: project.id, expectedVersion: project.version },
              project.version
            ),
            resource: undefined,
          } as DevCommand),
        'identity_mismatch'
      )
      expectCode(
        () =>
          unbind({
            ...projectCommand(
              { projectId: project.id, expectedVersion: project.version },
              project.version
            ),
            scope: otherScope,
          } as DevCommand),
        'unauthorized'
      )
      expectCode(
        () =>
          unbind(
            projectCommand(
              { projectId: '00000000-0000-4000-8000-0000000000ff', expectedVersion: 1 },
              1
            )
          ),
        'not_found'
      )

      provider(
        runtime,
        'dev.session.archive'
      )(command({ runtimeSessionId: session.id, expectedGeneration: session.generation }))
      const removed = unbind(
        projectCommand({ projectId: project.id, expectedVersion: project.version }, project.version)
      ) as Project
      expect(removed.id).toBe(project.id)
      expect(events.at(-1)).toMatchObject({
        event: 'dev.project.updated',
        payload: { kind: 'project.unbound', projectId: project.id },
      })
      // The repository files are never touched.
      expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('kept\n')
      expect(runtime.findRepoBindings(project.repoIds[0]!)).toEqual([])

      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(
        (provider(restarted, 'dev.project.list')(command({})) as { items: Project[] }).items
      ).toEqual([])
      expectCode(
        () => provider(restarted, 'dev.project.get')(command({ projectId: project.id })),
        'not_found'
      )
      // The same cloud project can be bound again after an unbind.
      runtime.upsertProject(project)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a folder on this computer leaves its project: never the first, nor one a session is in', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const events: Array<{ event: string; payload: unknown }> = []
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        publish: (event, payload) => events.push({ event, payload }),
      })
      const first = project.repoIds[0]!
      runtime.upsertProject({
        ...project,
        repos: [{ repoId: first, rootBookmarkId: 'bookmark-1', canonicalRoot: '/work/adea' }],
      })
      const added = runtime.addLocalRepo({
        projectId: project.id,
        rootBookmarkId: 'bookmark-2',
        canonicalRoot: '/work/docs',
      })
      const second = added.repoIds[1]!
      expect(added.version).toBe(2)

      // The project's main folder leaves with the project.
      expectCode(
        () => runtime.removeLocalRepo({ projectId: project.id, repoId: first }),
        'invalid_state'
      )
      expectCode(
        () => runtime.removeLocalRepo({ projectId: project.id, repoId: 'unknown' }),
        'not_found'
      )
      // A session not archived in the folder holds it, whatever its lifecycle.
      const inFolder = { ...session, repoId: second, lifecycle: 'completed' as const }
      runtime.upsertSession(inFolder)
      expectCode(
        () => runtime.removeLocalRepo({ projectId: project.id, repoId: second }),
        'invalid_state'
      )
      runtime.upsertSession({ ...inFolder, archived: true, version: inFolder.version + 1 })

      // The composition's own check refuses before anything is written.
      expectCode(
        () =>
          runtime.removeLocalRepo({
            projectId: project.id,
            repoId: second,
            beforeRemove: () => {
              throw new DevAuthorityError('invalid_state', 'archive the worktrees first')
            },
          }),
        'invalid_state'
      )
      expect(runtime.listProjects()[0]!.repoIds).toEqual([first, second])

      let remaining: unknown
      events.length = 0
      const removed = runtime.removeLocalRepo({
        projectId: project.id,
        repoId: second,
        beforeRemove: (projects) => {
          remaining = projects
        },
      })
      expect(remaining).toEqual([{ projectId: project.id, repoIds: [first] }])
      expect(removed.repoIds).toEqual([first])
      expect(removed.repos?.map((repo) => repo.repoId)).toEqual([first])
      expect(removed.version).toBe(3)
      expect(events.map((entry) => entry.event)).toEqual(['dev.project.updated'])
      expect(events[0]!.payload).toMatchObject({ kind: 'project.updated', version: 3 })

      // Durable across a restart, and the same root can be bound again.
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(restarted.listProjects()[0]!.repoIds).toEqual([first])
      expect(
        restarted.addLocalRepo({
          projectId: project.id,
          rootBookmarkId: 'bookmark-2',
          canonicalRoot: '/work/docs',
        }).repoIds
      ).toHaveLength(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('leaves v1 authority files byte-identical and unread', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
    try {
      const directory = join(dataDir, 'dev-runtime', 'project-session')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const v1Record = {
        scope,
        groups: [{ id: '00000000-0000-4000-8000-000000000010', name: 'Product' }],
        projects: [{ ...project, name: 'Adea', groupIds: [] }],
        sessions: [session],
        archiveRecords: [],
      }
      const v1ScopeDigest = createHash('sha256')
        .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
        .digest('hex')
      for (const name of [`authority-${v1ScopeDigest}.sqlite3`, 'authority.sqlite3']) {
        const v1 = createDurableSqliteStore<typeof v1Record>({
          file: join(directory, name),
          schemaVersion: 1,
          label: 'v1 fixture',
          scope,
        })
        v1.load()
        v1.save([v1Record])
      }
      const legacyEnvelope = JSON.stringify({ schemaVersion: 1, records: [v1Record] })
      writeFileSync(join(directory, 'authority.json'), legacyEnvelope, { mode: 0o600 })
      writeFileSync(join(directory, 'projection.json'), legacyEnvelope, { mode: 0o600 })
      const snapshot = () =>
        new Map(
          readdirSync(directory)
            .filter((name) => !name.startsWith('authority-v2-'))
            .map((name) => [name, readFileSync(join(directory, name)).toString('base64')])
        )
      const before = snapshot()

      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      // Nothing from v1 is read: the v2 partition starts empty.
      expect(
        (provider(runtime, 'dev.project.list')(command({})) as { items: Project[] }).items
      ).toEqual([])
      expect(
        (provider(runtime, 'dev.session.list')(command({})) as { items: RuntimeSession[] }).items
      ).toEqual([])
      runtime.upsertProject(project)
      registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })

      expect(snapshot()).toEqual(before)
      expect(basename(authorityFile(dataDir))).toMatch(/^authority-v2-[0-9a-f]{64}\.sqlite3$/)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a v2 record that carries groups or local project names fails closed', () => {
    for (const mutate of [
      (record: Record<string, unknown>) => ({ ...record, groups: [] }),
      (record: Record<string, unknown>) => ({
        ...record,
        projects: (record.projects as Array<Record<string, unknown>>).map((entry) => ({
          ...entry,
          name: 'Adea',
        })),
      }),
    ]) {
      const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-register-'))
      try {
        seedRuntime(dataDir)
        const database = new Database(authorityFile(dataDir))
        const payload = JSON.parse(
          (
            database.query('SELECT payload FROM durable_store_records WHERE id = 1').get() as {
              payload: string
            }
          ).payload
        ) as Array<Record<string, unknown>>
        database
          .query('UPDATE durable_store_records SET payload = ? WHERE id = 1')
          .run(JSON.stringify([mutate(payload[0]!)]))
        database.close()
        expectCode(
          () =>
            registerProjectSessionRuntime({
              authority: { registerCommandProvider() {} },
              dataDir,
              scope,
            }),
          'corrupt_state'
        )
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }
  })
})

describe('session input transfer and projection retention', () => {
  test('Dev-to-Chat-to-Dev transfer preserves native identity and never spawns a second session', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-session-transfer-'))
    try {
      const runtime = seedRuntime(dataDir)
      const transfer = provider(runtime, 'dev.session.transferInput')
      const list = provider(runtime, 'dev.session.list')

      const toChat = transfer(
        command(
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            fromView: 'dev',
            toView: 'chat',
            expectedOwnerVersion: session.version,
          },
          scope,
          {
            resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
          }
        )
      ) as RuntimeSession
      expect(toChat).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
        projection: 'structured',
        lifecycle: 'active',
        generation: session.generation + 1,
        version: session.version + 1,
      })

      const toDev = transfer(
        command(
          {
            runtimeSessionId: session.id,
            expectedGeneration: toChat.generation,
            fromView: 'chat',
            toView: 'dev',
            expectedOwnerVersion: toChat.version,
          },
          scope,
          {
            resource: { kind: 'runtime_session', id: session.id, generation: toChat.generation },
          }
        )
      ) as RuntimeSession
      expect(toDev).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
        generation: session.generation + 2,
        version: session.version + 2,
      })

      // The registry still holds exactly the one native session: the view
      // round-trip transferred input ownership, it did not spawn a session.
      const items = (list(command({})) as { items: RuntimeSession[] }).items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('an unsupported structured projection stays one truthful fallback session', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-session-fallback-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, projection: 'terminal_fallback' })

      const items = (
        provider(runtime, 'dev.session.list')(command({})) as { items: RuntimeSession[] }
      ).items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        projection: 'terminal_fallback',
      })

      // The Agent view resolves the same native session; no second session is
      // created for a fallback projection. Surface labeling is covered by the
      // chat-surface presentation tests.
      const fetched = provider(
        runtime,
        'dev.session.get'
      )(command({ runtimeSessionId: session.id })) as RuntimeSession
      expect(fetched).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        projection: 'terminal_fallback',
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('workspace deletion session detachment', () => {
  test('blocks live sessions without mutating state; archives idle history and removes project bindings durably', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-delete-sessions-'))
    try {
      const runtime = seedRuntime(dataDir)
      expect(runtime.workspaceDeletionBlockers()).toEqual([session.id])
      expectCode(() => runtime.archiveWorkspaceForDeletion(), 'invalid_state')
      expect(runtime.getSession(session.id)?.archived).toBe(false)
      runtime.upsertSession({ ...session, lifecycle: 'completed', version: 2 })
      expect(runtime.workspaceDeletionBlockers()).toEqual([])
      expect(runtime.archiveWorkspaceForDeletion()).toBe(1)
      expect(runtime.getSession(session.id)).toMatchObject({
        archived: true,
        lifecycle: 'completed',
        version: 3,
      })
      expect(runtime.archiveRecords()).toHaveLength(1)
      expect(runtime.findRepoBindings(project.repoIds[0]!)).toEqual([])
      expect(runtime.archiveWorkspaceForDeletion()).toBe(0)
      const restarted = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      expect(restarted.getSession(session.id)?.archived).toBe(true)
      expect(restarted.archiveRecords()).toHaveLength(1)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('Dev-to-Chat-to-Dev transfer preserves native identity and never spawns a second session', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-session-transfer-'))
    try {
      const runtime = seedRuntime(dataDir)
      const transfer = provider(runtime, 'dev.session.transferInput')
      const list = provider(runtime, 'dev.session.list')

      const toChat = transfer(
        command(
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            fromView: 'dev',
            toView: 'chat',
            expectedOwnerVersion: session.version,
          },
          scope,
          {
            resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
          }
        )
      ) as RuntimeSession
      expect(toChat).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
        projection: 'structured',
        lifecycle: 'active',
        generation: session.generation + 1,
        version: session.version + 1,
      })

      const toDev = transfer(
        command(
          {
            runtimeSessionId: session.id,
            expectedGeneration: toChat.generation,
            fromView: 'chat',
            toView: 'dev',
            expectedOwnerVersion: toChat.version,
          },
          scope,
          {
            resource: { kind: 'runtime_session', id: session.id, generation: toChat.generation },
          }
        )
      ) as RuntimeSession
      expect(toDev).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
        generation: session.generation + 2,
        version: session.version + 2,
      })

      // The registry still holds exactly the one native session: the view
      // round-trip transferred input ownership, it did not spawn a session.
      const items = (list(command({})) as { items: RuntimeSession[] }).items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        repoId: session.repoId,
        worktreeId: session.worktreeId,
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('an unsupported structured projection stays one truthful fallback session', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-session-fallback-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      runtime.upsertProject(project)
      runtime.upsertSession({ ...session, projection: 'terminal_fallback' })

      const items = (
        provider(runtime, 'dev.session.list')(command({})) as { items: RuntimeSession[] }
      ).items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        projection: 'terminal_fallback',
      })

      // The Agent view resolves the same native session; no second session is
      // created for a fallback projection (the surface label is proved by the
      // chat-surface presentation tests).
      const fetched = provider(
        runtime,
        'dev.session.get'
      )(command({ runtimeSessionId: session.id })) as RuntimeSession
      expect(fetched).toMatchObject({
        id: session.id,
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        projection: 'terminal_fallback',
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('project/session authority rows', () => {
  const sessionAt = (index: number, version = 1): RuntimeSession => ({
    ...session,
    id: `00000000-0000-4000-8000-${(index + 256).toString(16).padStart(12, '0')}`,
    version,
  })
  const openRuntime = (dataDir: string) =>
    registerProjectSessionRuntime({ authority: { registerCommandProvider() {} }, dataDir, scope })
  const inspect = (dataDir: string) => {
    const db = new Database(authorityFile(dataDir), { readonly: true })
    try {
      const row = db
        .query(
          'SELECT schema_version AS schemaVersion, saved_at AS savedAt, payload FROM durable_store_records'
        )
        .get() as { schemaVersion: number; savedAt: string; payload: string }
      const items = db.query('SELECT id FROM durable_store_items ORDER BY seq').all() as {
        id: string
      }[]
      return { row, items: items.map((item) => item.id) }
    } finally {
      db.close()
    }
  }

  test('a session update writes that session alone, not the row holding every session', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-rows-'))
    try {
      const runtime = openRuntime(dataDir)
      runtime.upsertProject(project)
      for (let index = 0; index < 20; index += 1) runtime.upsertSession(sessionAt(index))
      const before = inspect(dataDir)
      runtime.upsertSession(sessionAt(7, 2))
      const after = inspect(dataDir)
      // The authority row is untouched by a session write and holds no session.
      expect(after.row.savedAt).toBe(before.row.savedAt)
      expect((JSON.parse(after.row.payload) as { sessions: unknown[] }[])[0]!.sessions).toEqual([])
      expect(after.row.schemaVersion).toBe(3)
      expect(after.items).toEqual(Array.from({ length: 20 }, (_, index) => sessionAt(index).id))
      // Reopened, every session is back in its original order, the update included.
      const reopened = openRuntime(dataDir)
      expect(reopened.getSession(sessionAt(7).id)?.version).toBe(2)
      const listed = provider(reopened, 'dev.session.list')(command({ limit: 100 })) as {
        items: RuntimeSession[]
      }
      expect(listed.items.map((item) => item.id).toSorted()).toEqual(after.items.toSorted())
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a store written with every session in its row is read, then moved to rows in one step', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-rows-migrate-'))
    try {
      const sessions = [sessionAt(1), sessionAt(2), sessionAt(3)]
      const directory = join(dataDir, 'dev-runtime', 'project-session')
      const file = join(
        directory,
        `authority-v2-${createHash('sha256')
          .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
          .digest('hex')}.sqlite3`
      )
      // What a build before rows wrote: schema 2, every session inside the authority row.
      createDurableSqliteStore({
        file,
        schemaVersion: 2,
        label: 'project/session authority',
        scope,
      }).save([
        {
          scope,
          projects: [
            { projectId: project.id, repoIds: project.repoIds, lifecycle: 'ready', version: 1 },
          ],
          sessions,
          archiveRecords: [],
          sessionCreates: [],
        },
      ])
      const runtime = openRuntime(dataDir)
      for (const stored of sessions) expect(runtime.getSession(stored.id)?.id).toBe(stored.id)
      const moved = inspect(dataDir)
      expect(moved.row.schemaVersion).toBe(3)
      expect(moved.items).toEqual(sessions.map((stored) => stored.id))
      expect((JSON.parse(moved.row.payload) as { sessions: unknown[] }[])[0]!.sessions).toEqual([])
      // A build that only knows schema 2 refuses the moved store instead of reading no sessions.
      expect(() =>
        createDurableSqliteStore({
          file,
          schemaVersion: 2,
          label: 'project/session authority',
          scope,
        }).load()
      ).toThrow()
      // Opening again reads the rows; nothing is moved twice.
      const again = openRuntime(dataDir)
      for (const stored of sessions) expect(again.getSession(stored.id)?.id).toBe(stored.id)
      again.upsertSession({ ...sessions[1]!, version: 2 })
      expect(openRuntime(dataDir).getSession(sessions[1]!.id)?.version).toBe(2)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a refused write leaves the stored sessions and the cache as they were', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-rows-refused-'))
    try {
      const runtime = openRuntime(dataDir)
      runtime.upsertProject(project)
      runtime.upsertSession(sessionAt(1))
      // A stale version is refused before anything is written.
      expectCode(() => runtime.upsertSession(sessionAt(1, 1)), 'stale_version')
      expect(inspect(dataDir).items).toEqual([sessionAt(1).id])
      expect(runtime.getSession(sessionAt(1).id)?.version).toBe(1)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a change the disk refused is not kept in memory, and works when tried again', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-rows-disk-'))
    const changeTriggers = (sql: (table: string) => string) => {
      const db = new Database(authorityFile(dataDir))
      try {
        for (const table of ['durable_store_records', 'durable_store_items']) db.run(sql(table))
      } finally {
        db.close()
      }
    }
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
        resolveImportRoot: () => ({ canonicalRoot: '/work/app' }),
      })
      runtime.upsertProject(project)
      runtime.upsertSession(session)
      const importProject = () =>
        provider(
          runtime,
          'dev.project.import'
        )(
          command({
            projectId: '00000000-0000-4000-8000-000000000021',
            rootBookmarkId: '00000000-0000-4000-8000-000000000060',
          })
        )
      const rename = () =>
        provider(
          runtime,
          'dev.session.rename'
        )(
          command({
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            displayName: 'Renamed',
          })
        )
      const projectIds = () =>
        (
          provider(runtime, 'dev.project.list')(command({})) as { items: { id: string }[] }
        ).items.map((item) => item.id)

      changeTriggers(
        (table) =>
          `CREATE TRIGGER full_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`
      )
      expect(importProject).toThrow()
      expect(rename).toThrow()
      expect(projectIds()).toEqual([project.id])
      expect(runtime.getSession(session.id)?.displayName).toBe('Foundation')

      changeTriggers((table) => `DROP TRIGGER full_${table}`)
      importProject()
      rename()
      expect(projectIds()).toHaveLength(2)
      expect(openRuntime(dataDir).getSession(session.id)?.displayName).toBe('Renamed')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
