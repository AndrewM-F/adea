import { describe, expect, test } from 'bun:test'
import { openRemoteChild } from '../src/lib/remote-child-presentation'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const selector = {
  intentId: '00000000-0000-4000-8000-000000000004',
  delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
}
const session = () => ({
  kind: 'control_plane_remote',
  id: 'remote',
  scope,
  lifecycle: 'active',
  archived: false,
  projection: 'remote_read_only',
  generation: 1,
  version: 1,
  remote: {
    ...selector,
    childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    ownerInstanceId: '00000000-0000-4000-8000-000000000005',
  },
})
function response(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-10-28T00:00:00.000Z',
    value,
  } as DevReply
}
describe('remote child presentation', () => {
  test('every open reattaches through the authority, including after navigation', async () => {
    const commands: DevCommand[] = []
    const runtime = {
      execute: async (command: DevCommand) => {
        commands.push(command)
        return response(command, session())
      },
    }
    const first = await openRemoteChild(runtime, scope, selector)
    const reopened = await openRemoteChild(runtime, scope, selector)
    expect(reopened).toEqual(first)
    expect(commands).toHaveLength(2)
    expect(commands.every((command) => command.operation === 'dev.session.attachRemote')).toBe(true)
    expect(commands[0]!.body).toEqual(selector)
    expect(commands[0]!.requestId).not.toBe(commands[1]!.requestId)
  })
  test('rejects mismatched scope, identity, disconnected and local sessions', async () => {
    for (const value of [
      { ...session(), scope: { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' } },
      {
        ...session(),
        remote: { ...session().remote, intentId: '00000000-0000-4000-8000-000000000099' },
      },
      { ...session(), lifecycle: 'disconnected' },
      {
        id: 'local',
        scope,
        projectId: 'project',
        repoId: 'repo',
        worktreeId: 'worktree',
        lifecycle: 'ready',
        archived: false,
        projection: 'structured',
        generation: 1,
        version: 1,
      },
    ]) {
      await expect(
        openRemoteChild({ execute: async (command) => response(command, value) }, scope, selector)
      ).rejects.toThrow()
    }
  })
  test('a revoked or stale owner refusal does not reuse an earlier session', async () => {
    let permitted = true
    const runtime = {
      execute: async (command: DevCommand) => {
        if (!permitted) throw new Error('unavailable')
        return response(command, session())
      },
    }
    await openRemoteChild(runtime, scope, selector)
    permitted = false
    await expect(openRemoteChild(runtime, scope, selector)).rejects.toThrow()
  })
})
