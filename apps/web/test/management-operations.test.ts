import { describe, expect, test } from 'bun:test'
import type { AgentHqDatabase } from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import { createManagementGateway } from '../src/server/management-gateway'
import {
  createManagementOperations,
  type ManagementExecutors,
} from '../src/server/management-operations'

const WORKSPACE = '0f3a2e1c-0000-4000-8000-000000000001'
const PROJECT = '0f3a2e1c-0000-4000-8000-000000000002'
const PRINCIPAL: UserPrincipalRef = { kind: 'user', userId: 'user-1' }
const DATABASE = {} as AgentHqDatabase

const project = {
  createdAt: '2026-10-09T00:00:00.000Z',
  iconKey: 'box',
  id: PROJECT,
  lifecycleState: 'active' as const,
  name: 'Lane',
  sortOrder: 0,
  sourceKind: 'none' as const,
  updatedAt: '2026-10-09T00:00:00.000Z',
  version: 1,
  visibility: 'workspace' as const,
  workspaceId: WORKSPACE,
}

type ExecutorCall = Readonly<{ args: readonly unknown[]; name: string }>

function harness() {
  const calls: ExecutorCall[] = []
  const authorized: Readonly<{ permission: string; workspaceId: string }>[] = []
  const overrides: Partial<ManagementExecutors> = {}
  async function record(name: string, args: unknown[]) {
    calls.push({ args, name })
  }
  function recorded(name: string, result: unknown) {
    return async (...args: unknown[]) => {
      await record(name, args)
      return result
    }
  }
  const executor = <Key extends keyof ManagementExecutors>(key: Key, result: unknown) =>
    (overrides[key] ?? recorded(key, result)) as ManagementExecutors[Key]
  const executors: ManagementExecutors = {
    archiveWorkspace: async (...args: unknown[]) => {
      await record('archiveWorkspace', args)
    },
    archiveProject: async (...args: unknown[]) => {
      await record('archiveProject', args)
    },
    createProject: executor('createProject', project),
    removeProjectMember: executor('removeProjectMember', true),
    promoteProjectState: executor('promoteProjectState', project),
    reopenWorkspace: executor('reopenWorkspace', project),
    reorderProjects: executor('reorderProjects', [project]),
    setProjectMember: executor('setProjectMember', {
      createdAt: project.createdAt,
      displayName: null,
      projectId: PROJECT,
      role: 'viewer' as const,
      updatedAt: project.updatedAt,
      userId: PRINCIPAL.userId,
    }),
    setProjectVisibility: executor('setProjectVisibility', project),
    softDeleteProject: async (...args: unknown[]) => {
      await record('softDeleteProject', args)
    },
    updateProject: executor('updateProject', project),
    updateWorkspace: executor('updateWorkspace', { ...project, version: 2 }),
  }
  Object.assign(executors, overrides)
  const gateway = createManagementGateway({
    async authorize(input) {
      authorized.push({ permission: input.permission, workspaceId: input.workspaceId })
      return true
    },
  })
  return {
    authorized,
    calls,
    operations: createManagementOperations({
      database: () => DATABASE,
      executors,
      gateway,
    }),
    setExecutor<Key extends keyof ManagementExecutors>(key: Key, value: ManagementExecutors[Key]) {
      Object.assign(executors, { [key]: value })
    },
    setResult(key: keyof ManagementExecutors, result: unknown) {
      Object.assign(executors, { [key]: recorded(key, result) })
    },
  }
}

describe('shared management operations (#1215)', () => {
  test('workspace update authorizes and executes the existing versioned API', async () => {
    const run = harness()
    run.setResult('updateWorkspace', { ...project, version: 3 })
    const outcome = await run.operations.workspaceUpdate({
      expectedVersion: 2,
      principal: PRINCIPAL,
      update: { name: 'Renamed' },
      workspaceId: WORKSPACE,
    })
    expect(outcome).toEqual({
      ok: true,
      operation: 'config.workspace.update',
      value: { ...project, version: 3 },
    })
    expect(run.authorized).toEqual([
      { permission: 'workspace.update', workspaceId: WORKSPACE },
      { permission: 'workspace.update', workspaceId: WORKSPACE },
    ])
    expect(run.calls).toEqual([
      {
        args: [DATABASE, WORKSPACE, PRINCIPAL, { expectedVersion: 2, update: { name: 'Renamed' } }],
        name: 'updateWorkspace',
      },
    ])
  })

  test('maps a stale workspace revision to a typed failure without leaking detail', async () => {
    const run = harness()
    run.setExecutor('updateWorkspace', async () => {
      // The real class names its message `Workspace version conflict`; the
      // gateway maps on that stable public refusal, not on a private field.
      throw Object.assign(new Error('Workspace version conflict'), {
        name: 'WorkspaceVersionConflictError',
      })
    })
    const outcome = await run.operations.workspaceUpdate({
      expectedVersion: 1,
      principal: PRINCIPAL,
      update: { name: 'Renamed' },
      workspaceId: WORKSPACE,
    })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure.code).toBe('stale_revision')
    expect(outcome.failure.message).toBe('Management target changed; refresh and retry')
  })

  test('maps a project order conflict to the same stale-revision contract', async () => {
    const run = harness()
    run.setExecutor('reorderProjects', async () => {
      throw new Error('Project order conflict')
    })
    const outcome = await run.operations.projectReorder({
      principal: PRINCIPAL,
      projectIds: [PROJECT],
      workspaceId: WORKSPACE,
    })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure.code).toBe('stale_revision')
  })

  test('confirmation operations route through their dedicated executor and null value', async () => {
    const run = harness()
    const archived = await run.operations.projectArchive({
      principal: PRINCIPAL,
      projectId: PROJECT,
      workspaceId: WORKSPACE,
    })
    const deleted = await run.operations.projectDelete({
      principal: PRINCIPAL,
      projectId: PROJECT,
      workspaceId: WORKSPACE,
    })
    expect(archived).toEqual({ ok: true, operation: 'project.archive', value: null })
    expect(deleted).toEqual({ ok: true, operation: 'project.delete', value: null })
    expect(run.calls.map((call) => call.name)).toEqual(['archiveProject', 'softDeleteProject'])
  })

  test('reopen passes the archived workspace authorization option', async () => {
    const run = harness()
    run.setResult('reopenWorkspace', { ...project, deleted: false })
    await run.operations.workspaceReopen({ principal: PRINCIPAL, workspaceId: WORKSPACE })
    expect(run.calls[0]).toEqual({
      args: [DATABASE, WORKSPACE, PRINCIPAL],
      name: 'reopenWorkspace',
    })
  })

  test('workspace archive requires confirmation and executes through the shared gateway', async () => {
    const run = harness()
    const unconfirmed = await run.operations.workspaceArchive({
      confirmed: false,
      principal: PRINCIPAL,
      workspaceId: WORKSPACE,
    })
    expect(unconfirmed).toEqual({
      ok: false,
      failure: {
        code: 'conflict',
        message: 'Management target requires explicit confirmation',
        operation: 'config.workspace.archive',
      },
    })
    expect(run.authorized).toEqual([])
    expect(run.calls).toEqual([])

    const archived = await run.operations.workspaceArchive({
      confirmed: true,
      principal: PRINCIPAL,
      workspaceId: WORKSPACE,
    })
    expect(archived).toEqual({ ok: true, operation: 'config.workspace.archive', value: null })
    expect(run.authorized).toEqual([
      { permission: 'workspace.archive', workspaceId: WORKSPACE },
      { permission: 'workspace.archive', workspaceId: WORKSPACE },
    ])
    expect(run.calls).toEqual([
      { args: [DATABASE, WORKSPACE, PRINCIPAL], name: 'archiveWorkspace' },
    ])
  })

  test('every cloud operation authorizes its permission and runs its own executor', async () => {
    const USER = '0f3a2e1c-0000-4000-8000-0000000000cc'
    const cases: ReadonlyArray<
      readonly [
        executor: keyof ManagementExecutors,
        permission: string,
        invoke: (operations: ReturnType<typeof harness>['operations']) => Promise<unknown>,
      ]
    > = [
      [
        'updateWorkspace',
        'workspace.update',
        (operations) =>
          operations.workspaceUpdate({
            expectedVersion: 2,
            principal: PRINCIPAL,
            update: { name: 'Renamed' },
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'reopenWorkspace',
        'workspace.update',
        (operations) =>
          operations.workspaceReopen({ principal: PRINCIPAL, workspaceId: WORKSPACE }),
      ],
      [
        'archiveWorkspace',
        'workspace.archive',
        (operations) =>
          operations.workspaceArchive({
            confirmed: true,
            principal: PRINCIPAL,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'createProject',
        'workspace.update',
        (operations) =>
          operations.projectCreate({
            iconKey: 'box',
            name: 'Created',
            principal: PRINCIPAL,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'updateProject',
        'workspace.update',
        (operations) =>
          operations.projectUpdate({
            name: 'Renamed',
            principal: PRINCIPAL,
            projectId: PROJECT,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'archiveProject',
        'workspace.update',
        (operations) =>
          operations.projectArchive({
            principal: PRINCIPAL,
            projectId: PROJECT,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'promoteProjectState',
        'workspace.update',
        (operations) =>
          operations.projectPromote({
            confirmed: true,
            expectedVersion: 1,
            principal: PRINCIPAL,
            projectId: PROJECT,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'softDeleteProject',
        'workspace.update',
        (operations) =>
          operations.projectDelete({
            principal: PRINCIPAL,
            projectId: PROJECT,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'reorderProjects',
        'workspace.update',
        (operations) =>
          operations.projectReorder({
            principal: PRINCIPAL,
            projectIds: [PROJECT],
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'setProjectVisibility',
        'membership.manage',
        (operations) =>
          operations.projectVisibilitySet({
            principal: PRINCIPAL,
            projectId: PROJECT,
            visibility: 'workspace',
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'setProjectMember',
        'membership.manage',
        (operations) =>
          operations.projectMemberSet({
            principal: PRINCIPAL,
            projectId: PROJECT,
            role: 'editor',
            userId: USER,
            workspaceId: WORKSPACE,
          }),
      ],
      [
        'removeProjectMember',
        'membership.manage',
        (operations) =>
          operations.projectMemberRemove({
            principal: PRINCIPAL,
            projectId: PROJECT,
            userId: USER,
            workspaceId: WORKSPACE,
          }),
      ],
    ]

    for (const [executor, permission, invoke] of cases) {
      const run = harness()
      const outcome = (await invoke(run.operations)) as { ok: boolean }
      expect(outcome.ok, executor).toBe(true)
      expect(
        run.calls.map((call) => call.name),
        executor
      ).toEqual([executor])
      expect(run.authorized, executor).toEqual([
        { permission, workspaceId: WORKSPACE },
        { permission, workspaceId: WORKSPACE },
      ])
    }
  })
})
