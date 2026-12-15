import { expect, test } from 'bun:test'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'

import { discardFailedSession } from '../src/sidebar/runtime-actions'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const session = { id: '00000000-0000-4000-8000-000000000004', generation: 7 }

function runtime(refuse?: 'dev.session.archive' | 'dev.session.delete') {
  const calls: DevCommand[] = []
  return {
    calls,
    execute: async (command: DevCommand): Promise<DevReply> => {
      calls.push(command)
      const reply = {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
      } as const
      return command.operation === refuse
        ? {
            ...reply,
            ok: false,
            error: { code: 'forbidden', retryable: false, message: 'Cleanup refused' },
          }
        : { ...reply, ok: true, value: {}, observedAt: '2026-12-15T00:00:00.000Z' }
    },
  }
}

test('archives before deleting and binds both commands to the exact session', async () => {
  const host = runtime()
  expect(await discardFailedSession(host, scope, session)).toEqual({ ok: true, value: 'deleted' })
  expect(host.calls.map(({ operation }) => operation)).toEqual([
    'dev.session.archive',
    'dev.session.delete',
  ])
  for (const command of host.calls) {
    expect(command.scope).toEqual(scope)
    expect(command.body).toEqual({ runtimeSessionId: session.id, expectedGeneration: 7 })
    expect(command.resource).toEqual({ kind: 'runtime_session', id: session.id, generation: 7 })
  }
})

test('never deletes after a refused archive and keeps a refused deletion archived', async () => {
  const archiveRefused = runtime('dev.session.archive')
  expect(await discardFailedSession(archiveRefused, scope, session)).toEqual({
    ok: false,
    code: 'forbidden',
    message: 'Cleanup refused',
  })
  expect(archiveRefused.calls.map(({ operation }) => operation)).toEqual(['dev.session.archive'])
  const deleteRefused = runtime('dev.session.delete')
  expect(await discardFailedSession(deleteRefused, scope, session)).toEqual({
    ok: true,
    value: 'archived',
  })
})
