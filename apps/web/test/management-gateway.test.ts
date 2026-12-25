import { describe, expect, test } from 'bun:test'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import type { ManagementOperationId } from '@adea-ai/types/management'

import { createManagementGateway, managementFailure } from '../src/server/management-gateway'

const PRINCIPAL: UserPrincipalRef = { kind: 'user', userId: 'user-1' }
const MANAGEMENT_WORKSPACE = '0f3a2e1c-0000-4000-8000-000000000001'
const MANAGEMENT_PROJECT = '0f3a2e1c-0000-4000-8000-000000000002'

type AuthorizeCall = Readonly<{
  includeArchived?: boolean
  permission: WorkspacePermission
  principal: UserPrincipalRef
  workspaceId: string
}>

function dependencies(options?: {
  allowed?: boolean
  allowedSequence?: boolean[]
  authorizeThrows?: boolean
}) {
  const authorized: AuthorizeCall[] = []
  let executed = 0
  return {
    authorized,
    dependencies: {
      async authorize(input: AuthorizeCall) {
        if (options?.authorizeThrows) throw new Error('authorization backend secret detail')
        authorized.push(input)
        if (options?.allowedSequence)
          return (
            options.allowedSequence[
              Math.min(authorized.length - 1, options.allowedSequence.length - 1)
            ] ?? true
          )
        return options?.allowed ?? true
      },
    },
    executed: () => executed,
    countExecution() {
      executed += 1
    },
  }
}

function gatewayFor(harness: ReturnType<typeof dependencies>) {
  return createManagementGateway(harness.dependencies)
}

describe('shared management gateway (#1215)', () => {
  test('runs an operation through the shared authorization before and after the wait', async () => {
    const harness = dependencies()
    const outcome = await gatewayFor(harness).run(
      'project.update',
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => {
        harness.countExecution()
        return { projectId: MANAGEMENT_PROJECT, updated: true }
      }
    )
    expect(outcome).toEqual({
      ok: true,
      operation: 'project.update',
      value: { projectId: MANAGEMENT_PROJECT, updated: true },
    })
    expect(harness.authorized).toEqual([
      { permission: 'workspace.update', principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      { permission: 'workspace.update', principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
    ])
    expect(harness.executed()).toBe(1)
  })

  test('an operation the inventory does not name is refused with a typed reason, never executed', async () => {
    const harness = dependencies()
    const outcome = await gatewayFor(harness).run(
      'project.not-a-catalogue-operation' as ManagementOperationId,
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => {
        harness.countExecution()
        return { projectId: MANAGEMENT_PROJECT, updated: true }
      }
    )
    expect(outcome).toEqual({
      failure: {
        code: 'unsupported',
        message: 'Management operation is not available on this lane',
        operation: 'project.not-a-catalogue-operation',
        reason: 'not_implemented',
      },
      ok: false,
    })
    expect(harness.authorized).toEqual([])
    expect(harness.executed()).toBe(0)
  })

  test('device-only management is refused with a typed reason and no side effects', async () => {
    const harness = dependencies()
    const outcome = await gatewayFor(harness).run(
      'memory.entry.update',
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => harness.countExecution()
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure).toEqual({
      code: 'unsupported',
      message: 'Management operation is not available on this lane',
      operation: 'memory.entry.update',
      reason: 'device_required',
    })
    expect(harness.authorized).toEqual([])
    expect(harness.executed()).toBe(0)
  })

  test('an authorization backend error becomes a bounded failure before execution', async () => {
    const harness = dependencies({ authorizeThrows: true })
    const outcome = await gatewayFor(harness).run(
      'project.update',
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => {
        harness.countExecution()
        return 'executed'
      }
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure).toEqual({
      code: 'unavailable',
      message: 'Management authorization is unavailable',
      operation: 'project.update',
    })
    expect(harness.executed()).toBe(0)
    expect(JSON.stringify(outcome)).not.toContain('secret')
  })

  test('a lost database connection is thrown on, never answered as a missing row', async () => {
    const harness = dependencies()
    const lost = Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })
    await expect(
      gatewayFor(harness).run(
        'project.update',
        { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
        async () => {
          throw lost
        }
      )
    ).rejects.toBe(lost)
  })

  test('denied authorization never executes', async () => {
    const harness = dependencies({ allowed: false })
    const outcome = await gatewayFor(harness).run(
      'project.delete',
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => harness.countExecution()
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure.code).toBe('forbidden')
    expect(harness.authorized).toHaveLength(1)
    expect(harness.executed()).toBe(0)
  })

  test('reopen passes the archived authorization flag on the entry and late checks', async () => {
    const harness = dependencies()
    await gatewayFor(harness).run(
      'config.workspace.reopen',
      { includeArchived: true, principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => 'reopened'
    )
    expect(harness.authorized).toEqual([
      {
        includeArchived: true,
        permission: 'workspace.update',
        principal: PRINCIPAL,
        workspaceId: MANAGEMENT_WORKSPACE,
      },
      {
        includeArchived: true,
        permission: 'workspace.update',
        principal: PRINCIPAL,
        workspaceId: MANAGEMENT_WORKSPACE,
      },
    ])
  })

  test('an authority denial that lands after the first check stops the effect', async () => {
    const harness = dependencies({ allowedSequence: [true, false] })
    const outcome = await gatewayFor(harness).run(
      'project.update',
      { principal: PRINCIPAL, workspaceId: MANAGEMENT_WORKSPACE },
      async () => {
        harness.countExecution()
        return 'executed'
      }
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.failure.code).toBe('forbidden')
    expect(harness.authorized).toHaveLength(2)
    expect(harness.executed()).toBe(0)
  })

  test('maps stale revisions, conflicts and unavailable rows to typed failures', () => {
    for (const [message, code] of [
      ['Workspace version conflict', 'stale_revision'],
      ['Workspace order conflict', 'stale_revision'],
      ['Project order conflict', 'stale_revision'],
      ['Project id conflict', 'conflict'],
      ['Project sharing forbidden', 'forbidden'],
      ['Project read-only', 'forbidden'],
      ['Project unavailable', 'unavailable'],
      ['Workspace unavailable', 'unavailable'],
      ['Workspace cleanup required', 'conflict'],
    ] as const) {
      const error = Object.assign(new Error(message), { name: message })
      expect(managementFailure('project.update' as ManagementOperationId, error)).toMatchObject({
        code,
        operation: 'project.update',
      })
    }
  })

  test('refuses to leak unknown error text through a typed failure', () => {
    const failure = managementFailure(
      'project.update',
      new Error('database exploded with secret detail')
    )
    expect(failure.code).toBe('unavailable')
    expect(failure.message).toBe('Management operation is unavailable')
    expect(JSON.stringify(failure)).not.toContain('secret')
  })
})
