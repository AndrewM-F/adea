// adea#329: the Sandbox session report and the guest bridge's replies are strict on the wire.
import { describe, expect, test } from 'bun:test'

import { decodeDevReply, devOperationDecoders } from '../src/dev-runtime'
import { decodeSandboxSessionReport, isSandboxGuestOperation } from '../src/sandbox-session'

const reply = (operation: string, value: unknown) => ({
  schemaVersion: 1,
  operation,
  requestId: '00000000-0000-4000-8000-000000000001',
  ok: true,
  value,
  observedAt: '2026-12-07T00:00:00.000Z',
})

describe('sandbox session wire', () => {
  test('the report decodes ready, stopped with restart, and failed; anything else is refused', () => {
    const ready = {
      runtimeSessionId: 's1',
      state: 'ready',
      sandboxId: 'adea-0123456789ab',
      guestPath: '/home/agent/workspace/app',
      generation: 2,
    }
    expect(decodeSandboxSessionReport(ready)).toEqual(ready as never)
    expect(() =>
      decodeSandboxSessionReport({
        ...ready,
        state: 'stopped',
        stoppedBy: 'outside',
        lostPanes: ['p-1'],
        action: 'restart',
      })
    ).not.toThrow()
    expect(() =>
      decodeSandboxSessionReport({
        ...ready,
        state: 'failed',
        failure: { code: 'network_blocked', message: 'Blocked.' },
      })
    ).not.toThrow()
    expect(() => decodeSandboxSessionReport({ ...ready, guestPath: 'relative' })).toThrow()
    expect(() => decodeSandboxSessionReport({ ...ready, state: 'booting' })).toThrow()
    expect(() => decodeSandboxSessionReport({ ...ready, hostPath: '/repo' })).toThrow()
    expect(() => decodeSandboxSessionReport({ ...ready, action: 'delete' })).toThrow()
  })

  test('a guest reply is decoded as the read it stands for; writes are not guest reads', () => {
    const page = { items: [], observedAt: '2026-12-07T00:00:00.000Z' }
    expect(() =>
      decodeDevReply(reply('dev.sandbox.guest', { operation: 'dev.files.list', value: page }))
    ).not.toThrow()
    expect(() =>
      decodeDevReply(
        reply('dev.sandbox.guest', { operation: 'dev.git.status', value: { worktreeId: 'w' } })
      )
    ).toThrow()
    expect(() =>
      decodeDevReply(reply('dev.sandbox.guest', { operation: 'dev.files.write', value: {} }))
    ).toThrow()
    expect(isSandboxGuestOperation('dev.git.diff')).toBe(true)
    expect(isSandboxGuestOperation('dev.git.commit')).toBe(false)
    expect(
      devOperationDecoders['dev.sandbox.guest'].request({
        runtimeSessionId: 's1',
        read: 'dev.files.search',
        worktreeId: 'w',
        query: 'x',
      })
    ).toMatchObject({ read: 'dev.files.search' })
    expect(() =>
      devOperationDecoders['dev.sandbox.guest'].request({
        runtimeSessionId: 's1',
        read: 'dev.git.commit',
        worktreeId: 'w',
      })
    ).toThrow()
  })
})
