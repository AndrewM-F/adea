// Correctness, refusal/security boundaries and operation bounds for the desktop workspace
// deletion protocol. The bridge and cloud calls are counted so a large pending fixture is scanned
// once, each receipt is committed/cancelled once and an unchanged refresh does no extra work.
import { describe, expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  desktopWorkspaceDeletion,
  retryPendingWorkspaceCloudCleanup,
  type PendingWorkspaceCleanup,
} from '../src/lib/desktop-workspace-deletion'

type MutablePending = { operationId: string; workspaceId: string; state: string }

const credential = { kind: 'temporary' as const, credential: 'test-guest-credential' }
const input = { confirmationName: 'Work', expectedVersion: 1 }
const result = { deleted: true as const, workspaceId: 'workspace', workspaces: [] }
const refusalMessages = {
  workspace_cleanup_completion_unverified: 'Can’t verify cleanup yet. Workspace kept.',
  workspace_cleanup_running_work: 'Stop running sessions first.',
  workspace_cleanup_managed_worktrees_pending: 'Clean up worktrees first.',
  workspace_cleanup_legacy_data_pending: 'Legacy device data can’t be cleaned up yet.',
  workspace_cleanup_ambiguous_data: 'Couldn’t verify this device’s data. Workspace kept.',
  workspace_cleanup_additional_scope: 'Couldn’t verify this device’s data. Workspace kept.',
  memory_unavailable: 'Couldn’t verify this device’s data. Workspace kept.',
} as const
const fallbackRefusal = 'Couldn’t verify device cleanup. Stay online and retry. Workspace kept.'

function makeDeletion() {
  return desktopWorkspaceDeletion({
    credential: () => credential,
    pending: () => {},
    invoke: async <T>(cmd: string) =>
      (cmd.endsWith('_pending') ? [] : { operationId: 'op-1', workspaceId: 'ws-1' }) as T,
  })
}

function largePending(count: number): MutablePending[] {
  return Array.from({ length: count }, (_, index) => ({
    operationId: `op-${index}`,
    workspaceId: `ws-${index}`,
    state:
      index % 32 === 0
        ? 'local_complete'
        : index % 8 === 0
          ? 'prepared'
          : index % 5 === 0
            ? 'failed'
            : 'deleting',
  }))
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (caughtError: unknown) => caughtError
  )
  expect(error).toBeInstanceOf(Error)
  return error as Error
}

function refusalHarness(thrown: () => unknown) {
  const stats = {
    bridge: 0,
    credentials: 0,
    publishes: 0,
    cloudPrepares: 0,
    cloudDeletes: 0,
    pendingRefreshes: 0,
  }
  const deletion = desktopWorkspaceDeletion({
    credential: () => {
      stats.credentials += 1
      return credential
    },
    pending: () => {
      stats.publishes += 1
    },
    invoke: async <T>(cmd: string): Promise<T> => {
      stats.bridge += 1
      if (cmd.endsWith('_prepare')) throw thrown()
      if (cmd.endsWith('_pending')) {
        stats.pendingRefreshes += 1
        return [] as T
      }
      return {} as T
    },
  })
  const client = {
    prepareWorkspaceDeletion: async () => {
      stats.cloudPrepares += 1
      return { cleanupPending: true }
    },
    deleteWorkspace: async () => {
      stats.cloudDeletes += 1
      return result
    },
  } as unknown as AgentHqApiClient
  deletion.attach(client)
  return { client, stats }
}

describe('refusal equivalence and security boundaries', () => {
  test('maps every cleanup refusal code exactly, including wrapped and leftmost matches', async () => {
    const cases: Array<[string, string]> = [
      ...Object.entries(refusalMessages).flatMap(([code, message]): Array<[string, string]> => [
        [code, message],
        [`shell rejected: ${code} (retry)`, message],
      ]),
      ['workspace_cleanup_invalid_input', fallbackRefusal],
      ['shell rejected: workspace_cleanup_invalid_input (retry)', fallbackRefusal],
      ['workspace_cleanup_running_work_extra', fallbackRefusal],
      ['workspace_cleanup_running_workXYZ', refusalMessages.workspace_cleanup_running_work],
      [
        'memory_unavailable before workspace_cleanup_running_work',
        refusalMessages.memory_unavailable,
      ],
      ['workspace_cleanup_invalid_input then workspace_cleanup_running_work', fallbackRefusal],
      ['', fallbackRefusal],
    ]
    for (const [message, expected] of cases) {
      const { client, stats } = refusalHarness(() => new Error(message))
      const error = await caught(client.deleteWorkspace('workspace', input))
      expect(error.name).toBe('WorkspaceCleanupRefusal')
      expect(error.message).toBe(expected)
      expect(stats).toEqual({
        bridge: 1,
        credentials: 1,
        publishes: 0,
        cloudPrepares: 0,
        cloudDeletes: 0,
        pendingRefreshes: 0,
      })
    }
  })

  test('reads a throwing error message once and refuses non-Error throws without cloud calls', async () => {
    let messageReads = 0
    const error = new Error()
    Object.defineProperty(error, 'message', {
      configurable: true,
      get() {
        messageReads += 1
        return 'wrapped workspace_cleanup_ambiguous_data result'
      },
    })
    const withError = refusalHarness(() => error)
    expect((await caught(withError.client.deleteWorkspace('workspace', input))).message).toBe(
      refusalMessages.workspace_cleanup_ambiguous_data
    )
    expect(messageReads).toBe(1)
    expect(withError.stats.cloudPrepares).toBe(0)
    expect(withError.stats.cloudDeletes).toBe(0)

    const withString = refusalHarness(() => 'workspace_cleanup_running_work')
    expect((await caught(withString.client.deleteWorkspace('workspace', input))).message).toBe(
      fallbackRefusal
    )
    expect(withString.stats.cloudPrepares).toBe(0)
    expect(withString.stats.cloudDeletes).toBe(0)
  })

  test('missing credential refuses before any bridge, publication or cloud mutation', async () => {
    let credentialReads = 0
    let bridgeCalls = 0
    let publishes = 0
    const deletion = desktopWorkspaceDeletion({
      credential: () => {
        credentialReads += 1
        return undefined
      },
      pending: () => {
        publishes += 1
      },
      invoke: async <T>() => {
        bridgeCalls += 1
        return {} as T
      },
    })
    const resumeError = await caught(deletion.resume())
    expect(resumeError.name).toBe('WorkspaceCleanupRefusal')
    expect(resumeError.message).toBe(fallbackRefusal)
    expect({ credentialReads, bridgeCalls, publishes }).toEqual({
      credentialReads: 1,
      bridgeCalls: 0,
      publishes: 0,
    })

    let cloudPrepares = 0
    let cloudDeletes = 0
    const client = {
      prepareWorkspaceDeletion: async () => {
        cloudPrepares += 1
        return { cleanupPending: true }
      },
      deleteWorkspace: async () => {
        cloudDeletes += 1
        return result
      },
    } as unknown as AgentHqApiClient
    deletion.attach(client)
    const deleteError = await caught(client.deleteWorkspace('workspace', input))
    expect(deleteError.message).toBe(fallbackRefusal)
    expect({ credentialReads, bridgeCalls, publishes, cloudPrepares, cloudDeletes }).toEqual({
      credentialReads: 2,
      bridgeCalls: 0,
      publishes: 0,
      cloudPrepares: 0,
      cloudDeletes: 0,
    })
  })
})

describe('unchanged refresh, resume and retry bounds', () => {
  test('unchanged refresh publishes the wire records once per call and fences stale identities', async () => {
    const records: PendingWorkspaceCleanup[] = largePending(512)
    let bridgeCalls = 0
    let currentChecks = 0
    const published: Array<readonly PendingWorkspaceCleanup[]> = []
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: (next) => {
        published.push(next)
      },
      invoke: async <T>(cmd: string) => {
        bridgeCalls += 1
        expect(cmd).toBe('desktop_identity_workspace_cleanup_pending')
        return records as T
      },
    })
    for (let index = 0; index < 3; index += 1) {
      const next = await deletion.refreshPending(() => {
        currentChecks += 1
        return true
      })
      expect(next).toBe(records)
    }
    expect(bridgeCalls).toBe(3)
    expect(currentChecks).toBe(3)
    expect(published).toHaveLength(3)
    for (const batch of published) expect(batch).toBe(records)

    const stale = await deletion.refreshPending(() => {
      currentChecks += 1
      return false
    })
    expect(stale).toBe(records)
    expect(bridgeCalls).toBe(4)
    expect(currentChecks).toBe(4)
    expect(published).toHaveLength(3)
  })

  test('large resume commits every receipt once in order with one captured proof and refresh', async () => {
    const records = largePending(512)
    let operationIdReads = 0
    const instrumented = records.map((record) => ({
      workspaceId: record.workspaceId,
      state: record.state,
      get operationId() {
        operationIdReads += 1
        return record.operationId
      },
    }))
    const commits: Array<{ operationId?: unknown; credential?: unknown }> = []
    let pendingCalls = 0
    let credentialReads = 0
    const published: Array<readonly PendingWorkspaceCleanup[]> = []
    const deletion = desktopWorkspaceDeletion({
      credential: () => {
        credentialReads += 1
        return credential
      },
      pending: (next) => {
        published.push(next)
      },
      invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
        if (cmd.endsWith('_pending')) {
          pendingCalls += 1
          return (pendingCalls === 1 ? instrumented : []) as T
        }
        expect(cmd).toBe('desktop_identity_workspace_cleanup_commit')
        commits.push({ operationId: args?.operationId, credential: args?.credential })
        return {} as T
      },
    })

    expect(await deletion.resume()).toEqual([])
    expect(credentialReads).toBe(1)
    expect(pendingCalls).toBe(2)
    expect(operationIdReads).toBe(512)
    expect(commits).toHaveLength(512)
    for (let index = 0; index < commits.length; index += 1) {
      expect(commits[index]).toEqual({
        operationId: `op-${index}`,
        credential,
      })
    }
    expect(published).toEqual([instrumented, []])
  })

  test('resume reuses one operationId read for a failed commit and its single cancel', async () => {
    let operationIdReads = 0
    const receipt = {
      workspaceId: 'ws-1',
      state: 'prepared',
      get operationId() {
        operationIdReads += 1
        return 'op-1'
      },
    }
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = []
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: () => {},
      invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args })
        if (cmd.endsWith('_pending')) return [receipt] as T
        if (cmd.endsWith('_commit')) throw new Error('workspace_cleanup_completion_unverified')
        if (cmd.endsWith('_cancel')) throw new Error('workspace_cleanup_pending')
        throw new Error(`unexpected ${cmd}`)
      },
    })
    expect(await deletion.resume()).toEqual([receipt])
    expect(operationIdReads).toBe(1)
    expect(calls.map(({ cmd }) => cmd.replace('desktop_identity_workspace_cleanup_', ''))).toEqual([
      'pending',
      'commit',
      'cancel',
      'pending',
    ])
    expect(calls[1]!.args).toEqual({ operationId: 'op-1', credential })
    expect(calls[2]!.args).toEqual({ operationId: 'op-1', credential })
  })

  test('resume stops after its identity becomes stale without reading or refreshing later receipts', async () => {
    const records = largePending(512)
    let operationIdReads = 0
    const instrumented = records.map((record) => ({
      workspaceId: record.workspaceId,
      state: record.state,
      get operationId() {
        operationIdReads += 1
        return record.operationId
      },
    }))
    const calls: string[] = []
    let current = true
    let commits = 0
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: () => {},
      invoke: async <T>(cmd: string) => {
        calls.push(cmd)
        if (cmd.endsWith('_pending')) return instrumented as T
        expect(cmd).toBe('desktop_identity_workspace_cleanup_commit')
        commits += 1
        if (commits === 3) current = false
        return {} as T
      },
    })
    const resumed = await deletion.resume(() => current)
    expect(resumed).toBe(instrumented)
    expect(commits).toBe(3)
    expect(operationIdReads).toBe(3)
    expect(calls).toEqual([
      'desktop_identity_workspace_cleanup_pending',
      'desktop_identity_workspace_cleanup_commit',
      'desktop_identity_workspace_cleanup_commit',
      'desktop_identity_workspace_cleanup_commit',
    ])
  })

  test('retry scans the large fixture once in order and only for local_complete receipts', async () => {
    const records = largePending(512)
    let stateReads = 0
    let workspaceIdReads = 0
    const instrumented = records.map((record) => ({
      operationId: record.operationId,
      get workspaceId() {
        workspaceIdReads += 1
        return record.workspaceId
      },
      get state() {
        stateReads += 1
        return record.state
      },
    }))
    const gets: string[] = []
    const deletes: Array<{ workspaceId: string; input: unknown }> = []
    let currentChecks = 0
    const client = {
      getWorkspace: async (workspaceId: string) => {
        gets.push(workspaceId)
        return {
          workspace: { name: `Workspace ${workspaceId}`, version: gets.length },
        }
      },
      deleteWorkspace: async (workspaceId: string, deletionInput: typeof input) => {
        deletes.push({ workspaceId, input: deletionInput })
        return result
      },
    } as unknown as AgentHqApiClient

    expect(
      await retryPendingWorkspaceCloudCleanup(client, instrumented, () => {
        currentChecks += 1
        return true
      })
    ).toBe(true)
    const selected = records.filter((record) => record.state === 'local_complete')
    expect(selected).toHaveLength(16)
    expect(stateReads).toBe(512)
    expect(workspaceIdReads).toBe(selected.length)
    expect(gets).toEqual(selected.map((record) => record.workspaceId))
    expect(deletes).toEqual(
      selected.map((record, index) => ({
        workspaceId: record.workspaceId,
        input: {
          confirmationName: `Workspace ${record.workspaceId}`,
          expectedVersion: index + 1,
        },
      }))
    )
    expect(currentChecks).toBe(selected.length * 3 + 1)
  })

  test('retry validates identity only after snapshotting, and does not filter an empty list', async () => {
    const records = largePending(512)
    let stateReads = 0
    const instrumented = records.map((record) => ({
      operationId: record.operationId,
      workspaceId: record.workspaceId,
      get state() {
        stateReads += 1
        return record.state
      },
    }))
    let cloudCalls = 0
    const client = {
      getWorkspace: async () => {
        cloudCalls += 1
        return { workspace: { name: 'Work', version: 1 } }
      },
      deleteWorkspace: async () => {
        cloudCalls += 1
        return result
      },
    } as unknown as AgentHqApiClient
    let currentChecks = 0
    expect(
      await retryPendingWorkspaceCloudCleanup(client, instrumented, () => {
        currentChecks += 1
        return false
      })
    ).toBe(false)
    expect(stateReads).toBe(512)
    expect(cloudCalls).toBe(0)
    expect(currentChecks).toBe(1)

    let filterReads = 0
    const empty = new Proxy([] as PendingWorkspaceCleanup[], {
      get(target, property, receiver) {
        if (property === 'filter') filterReads += 1
        return Reflect.get(target, property, receiver)
      },
    })
    let emptyChecks = 0
    expect(
      await retryPendingWorkspaceCloudCleanup(client, empty, () => {
        emptyChecks += 1
        return true
      })
    ).toBe(true)
    expect(filterReads).toBe(0)
    expect(emptyChecks).toBe(1)
    expect(cloudCalls).toBe(0)

    let undefinedChecks = 0
    expect(
      await retryPendingWorkspaceCloudCleanup(undefined, instrumented, () => {
        undefinedChecks += 1
        return true
      })
    ).toBe(true)
    expect(undefinedChecks).toBe(1)
    expect(stateReads).toBe(512)
  })

  test('retry keeps the selected snapshot when pending entries change during an await', async () => {
    const pending: MutablePending[] = [
      { operationId: 'a', workspaceId: 'a', state: 'local_complete' },
      { operationId: 'b', workspaceId: 'b', state: 'prepared' },
      { operationId: 'c', workspaceId: 'c', state: 'local_complete' },
    ]
    const visited: string[] = []
    const client = {
      getWorkspace: async (workspaceId: string) => {
        visited.push(`get:${workspaceId}`)
        if (workspaceId === 'a') {
          pending[1]!.state = 'local_complete'
          pending[2]!.state = 'failed'
        }
        return { workspace: { name: workspaceId, version: 1 } }
      },
      deleteWorkspace: async (workspaceId: string) => {
        visited.push(`delete:${workspaceId}`)
        return result
      },
    } as unknown as AgentHqApiClient
    expect(await retryPendingWorkspaceCloudCleanup(client, pending, () => true)).toBe(true)
    expect(visited).toEqual(['get:a', 'delete:a', 'get:c', 'delete:c'])
  })
})

describe('action, error and cleanup call bounds', () => {
  test('cloud prepare failure cancels once, refreshes once and falls back to a prepared receipt', async () => {
    const calls: string[] = []
    const published: Array<readonly PendingWorkspaceCleanup[]> = []
    const client = {
      prepareWorkspaceDeletion: async () => {
        throw new Error('Control Plane purge unavailable')
      },
      deleteWorkspace: async () => {
        calls.push('cloud-delete')
        return result
      },
    } as unknown as AgentHqApiClient
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: (next) => {
        published.push(next)
      },
      invoke: async <T>(cmd: string) => {
        calls.push(cmd.replace('desktop_identity_workspace_cleanup_', ''))
        if (cmd.endsWith('_prepare')) return { operationId: 'op-1', workspaceId: 'ws-1' } as T
        if (cmd.endsWith('_cancel')) throw new Error('workspace_cleanup_pending')
        if (cmd.endsWith('_pending')) throw new Error('disk unavailable')
        throw new Error(`unexpected ${cmd}`)
      },
    })
    deletion.attach(client)
    const error = await caught(client.deleteWorkspace('ws-1', input))
    expect(error.message).toBe('Control Plane purge unavailable')
    expect(calls).toEqual(['prepare', 'cancel', 'pending'])
    expect(published).toEqual([[{ operationId: 'op-1', workspaceId: 'ws-1', state: 'prepared' }]])
  })

  test('commit failure refreshes once and falls back to a failed receipt without touching cloud', async () => {
    const calls: string[] = []
    const published: Array<readonly PendingWorkspaceCleanup[]> = []
    let cloudDeletes = 0
    const client = {
      prepareWorkspaceDeletion: async () => ({ cleanupPending: true }),
      deleteWorkspace: async () => {
        cloudDeletes += 1
        return result
      },
    } as unknown as AgentHqApiClient
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: (next) => {
        published.push(next)
      },
      invoke: async <T>(cmd: string) => {
        calls.push(cmd.replace('desktop_identity_workspace_cleanup_', ''))
        if (cmd.endsWith('_prepare')) return { operationId: 'op-1', workspaceId: 'ws-1' } as T
        if (cmd.endsWith('_commit')) throw new Error('disk unavailable')
        if (cmd.endsWith('_pending')) throw new Error('disk unavailable')
        throw new Error(`unexpected ${cmd}`)
      },
    })
    deletion.attach(client)
    const error = await caught(client.deleteWorkspace('ws-1', input))
    expect(error.name).toBe('WorkspaceCleanupPending')
    expect(error.message).toBe('Cleanup pending. Workspace kept.')
    expect(calls).toEqual(['prepare', 'commit', 'pending'])
    expect(cloudDeletes).toBe(0)
    expect(published).toEqual([
      [{ operationId: 'op-1', workspaceId: 'ws-1', state: 'deleting' }],
      [{ operationId: 'op-1', workspaceId: 'ws-1', state: 'failed' }],
    ])
  })

  test('success ignores a late commit/refresh failure and still returns the cloud result', async () => {
    const calls: string[] = []
    const published: Array<readonly PendingWorkspaceCleanup[]> = []
    let commits = 0
    const client = {
      prepareWorkspaceDeletion: async () => ({ cleanupPending: true }),
      deleteWorkspace: async () => result,
    } as unknown as AgentHqApiClient
    const deletion = desktopWorkspaceDeletion({
      credential: () => credential,
      pending: (next) => {
        published.push(next)
      },
      invoke: async <T>(cmd: string) => {
        calls.push(cmd.replace('desktop_identity_workspace_cleanup_', ''))
        if (cmd.endsWith('_prepare')) return { operationId: 'op-1', workspaceId: 'ws-1' } as T
        if (cmd.endsWith('_commit')) {
          commits += 1
          if (commits === 2) throw new Error('late commit failed')
          return {} as T
        }
        if (cmd.endsWith('_pending')) throw new Error('disk unavailable')
        throw new Error(`unexpected ${cmd}`)
      },
    })
    deletion.attach(client)
    expect(await client.deleteWorkspace('ws-1', input)).toEqual(result)
    expect(calls).toEqual(['prepare', 'commit', 'commit', 'pending'])
    expect(published).toEqual([[{ operationId: 'op-1', workspaceId: 'ws-1', state: 'deleting' }]])
  })

  test('a fresh service instance wraps once and isolates its attachment ledger from another', async () => {
    const wraps: number[] = []
    const makeClient = (index: number) =>
      ({
        prepareWorkspaceDeletion: async () => ({ cleanupPending: true }),
        deleteWorkspace: async () => {
          wraps.push(index)
          return result
        },
      }) as unknown as AgentHqApiClient
    const first = makeDeletion()
    const client = makeClient(1)
    first.attach(client)
    first.attach(client)
    await client.deleteWorkspace('ws-1', input)
    expect(wraps).toEqual([1])

    const second = makeDeletion()
    second.attach(client)
    await client.deleteWorkspace('ws-1', input)
    expect(wraps).toEqual([1, 1])
  })
})
