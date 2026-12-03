import { describe, expect, test } from 'bun:test'

import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type {
  DevCommand,
  DevReply,
  DevStreamFrame,
  DevStreamGrant,
  PeerMachine,
  Scope,
} from '@adea-ai/types/dev-runtime'

import { createPeerRouter } from '../src/lib/desktop-peer-router'

const SELF: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PEER: Scope = { ...SELF, runtimeNodeId: '00000000-0000-4000-8000-000000000009' }
const STRANGER: Scope = { ...SELF, runtimeNodeId: '00000000-0000-4000-8000-000000000077' }

const ok = (command: DevCommand, value: unknown): DevReply => ({
  schemaVersion: 1,
  operation: command.operation,
  requestId: command.requestId,
  ok: true,
  value,
  observedAt: new Date().toISOString(),
})

function shell(peers: () => PeerMachine[]) {
  const sent: DevCommand[] = []
  const peerCalls: Array<{ peerOperation: string; body: Record<string, unknown> }> = []
  let output = ['he', 'llo']
  const execute = async (command: DevCommand): Promise<DevReply> => {
    sent.push(command)
    if (command.operation === 'dev.peer.list')
      return ok(command, { items: peers(), observedAt: new Date().toISOString() })
    if (command.operation === 'dev.peer.exec') {
      const body = command.body as { peerOperation: string; body: Record<string, unknown> }
      peerCalls.push(body)
      if (body.peerOperation === 'peer.terminal.read') {
        const from = BigInt(body.body.fromSequence as string)
        const next = output.shift()
        const bytes = next ?? ''
        return ok(command, {
          sequence: from.toString(),
          nextSequence: (from + BigInt(bytes.length)).toString(),
          data: btoa(bytes),
          ...(next === undefined ? { closed: 'exited' } : {}),
        })
      }
      if (body.peerOperation === 'peer.terminal.write') return ok(command, { written: 1 })
      return ok(command, { items: [], observedAt: new Date().toISOString() })
    }
    return ok(command, { local: true })
  }
  return { execute, sent, peerCalls, setOutput: (next: string[]) => (output = next) }
}

const machine = (grant: PeerMachine['grant']): PeerMachine => ({
  machineId: 'm1',
  name: 'studio',
  via: 'direct',
  state: 'reachable',
  grant,
  ...(grant === 'live' ? { access: 'full' as const, scope: PEER, label: 'Studio' } : {}),
})

describe('commands for machines this app controls', () => {
  test('this app’s own scope goes to the shell as it is', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const command = buildDevCommand({ operation: 'dev.project.list', scope: SELF, body: {} })
    expect(await router.execute(command)).toMatchObject({ ok: true, value: { local: true } })
    expect(host.sent).toEqual([command])
  })

  test('a controlled machine’s scope is sent there, answered under the caller’s request id', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const command = buildDevCommand({ operation: 'dev.session.list', scope: PEER, body: {} })
    const reply = await router.execute(command)
    expect(reply).toMatchObject({
      ok: true,
      operation: 'dev.session.list',
      requestId: command.requestId,
    })
    const exec = host.sent.find((sent) => sent.operation === 'dev.peer.exec')!
    expect(exec.scope).toEqual(SELF)
    expect(exec.body).toMatchObject({ machineId: 'm1', peerOperation: 'dev.session.list' })
  })

  test('an unknown scope is identity_mismatch and nothing is sent for it', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.session.list', scope: STRANGER, body: {} })
    )
    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'identity_mismatch', retryable: false },
    })
    expect(host.sent.every((sent) => sent.operation === 'dev.peer.list')).toBe(true)
  })

  test('a machine that revoked this app is permission_denied at once', async () => {
    let grant: PeerMachine['grant'] = 'live'
    let now = 0
    const host = shell(() => [machine(grant)])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF, now: () => now })
    const list = () =>
      router.execute(buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} }))
    await list()
    grant = 'revoked'
    now += 10_000
    await list()
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.session.list', scope: PEER, body: {} })
    )
    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'permission_denied', retryable: false },
    })
    expect(host.sent.some((sent) => sent.operation === 'dev.peer.exec')).toBe(false)
  })

  test('operations a machine cannot be asked for are refused here', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.repo.list', scope: PEER, body: {} })
    )
    expect(reply).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } })
  })

  test('a terminal on the machine streams through reads and writes there', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      sleep: async () => undefined,
    })
    const resource = { kind: 'terminal', id: 't1', generation: 2 }
    const attach = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.attach',
        scope: PEER,
        resource,
        body: { terminalId: 't1', expectedGeneration: 2, direction: 'read', fromSequence: '0' },
      })
    )
    const input = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.input',
        scope: PEER,
        resource,
        body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
      })
    )
    if (!attach.ok || !input.ok) throw new Error('grants refused')
    const readGrant = attach.value as DevStreamGrant
    const writeGrant = input.value as DevStreamGrant
    expect(readGrant).toMatchObject({ scope: PEER, direction: 'read', resource })
    expect(readGrant.channelId).toBe(writeGrant.channelId)

    const frames: DevStreamFrame[] = []
    const closed = new Promise<string>((resolve) => {
      router.streams(undefined).connect(readGrant, {
        onFrame: (frame) => frames.push(frame),
        onClose: (_code, reason) => resolve(reason),
      })
    })
    expect(await closed).toBe('exited')
    expect(frames[0]).toMatchObject({ type: 'opened', nextSequence: '0', generation: 2 })
    const text = frames
      .filter((frame) => frame.type === 'data')
      .map((frame) => new TextDecoder().decode((frame as { bytes: Uint8Array }).bytes))
      .join('')
    expect(text).toBe('hello')
    expect(
      frames
        .filter((frame) => frame.type === 'data')
        .map((frame) => (frame as { sequence: string }).sequence)
    ).toEqual(['0', '2'])

    const socket = router.streams(undefined).connect(writeGrant, {
      onFrame: () => undefined,
      onClose: () => undefined,
    })
    socket.send({
      type: 'input',
      sequence: '0',
      generation: 2,
      bytes: new TextEncoder().encode('ls\r'),
    })
    expect(socket.bufferedAmount).toBe(3)
    while (socket.bufferedAmount > 0) await Bun.sleep(1)
    const write = host.peerCalls.find((call) => call.peerOperation === 'peer.terminal.write')!
    expect(write.body).toMatchObject({ terminalId: 't1', generation: 2, data: btoa('ls\r') })
  })
  test('escape sequences that would act on this machine never reach the pane (round-2 N6)', async () => {
    const host = shell(() => [machine('live')])
    // OSC 52 (clipboard), cut across two reads, between ordinary output.
    host.setOutput(['a\x1b]5', '2;c;ZXZpbA==\x07b'])
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      sleep: async () => undefined,
    })
    const resource = { kind: 'terminal', id: 't1', generation: 2 }
    const attach = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.attach',
        scope: PEER,
        resource,
        body: { terminalId: 't1', expectedGeneration: 2, direction: 'read', fromSequence: '0' },
      })
    )
    if (!attach.ok) throw new Error('grant refused')
    const frames: DevStreamFrame[] = []
    await new Promise<string>((resolve) => {
      router.streams(undefined).connect(attach.value as DevStreamGrant, {
        onFrame: (frame) => frames.push(frame),
        onClose: (_code, reason) => resolve(reason),
      })
    })
    const data = frames.filter((frame) => frame.type === 'data') as Array<{
      sequence: string
      bytes: Uint8Array
    }>
    const shown = new TextDecoder().decode(
      Uint8Array.from(data.flatMap((frame) => [...frame.bytes]))
    )
    expect(shown).toBe(`a${'\0'.repeat(16)}b`)
    // Frames stay contiguous and count the machine's bytes: the cut OSC was held for one read.
    expect(data.map((frame) => frame.sequence)).toEqual(['0', '1'])
    expect(data[1]!.bytes.byteLength).toBe(17)
  })
})
