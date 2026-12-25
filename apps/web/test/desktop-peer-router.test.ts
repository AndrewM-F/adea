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
import { PEER_FILE_MAX_WRITE_BYTES } from '@adea-ai/types/peer-dev'
import type { AccountPeerMachine } from '@adea-ai/workspace-ui/account-peer-link'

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
      if (body.peerOperation === 'peer.terminal.write')
        return ok(command, { written: atob(body.body.data as string).length })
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

async function readFromPeer(
  answer: (from: string) => Record<string, unknown>,
  sleep: (ms: number) => Promise<void> = async () => {}
) {
  const host = shell(() => [machine('live')])
  const router = createPeerRouter({
    self: () => SELF,
    sleep,
    execute: async (command) => {
      const wrapped = command.body as {
        peerOperation?: string
        body?: { fromSequence: string }
      }
      if (command.operation === 'dev.peer.exec' && wrapped.peerOperation === 'peer.terminal.read')
        return ok(command, answer(wrapped.body!.fromSequence))
      return host.execute(command)
    },
  })
  const terminalId = 'lost-viewer'
  const resource = { kind: 'terminal', id: terminalId, generation: 2 }
  const reply = await router.execute(
    buildDevCommand({
      operation: 'dev.terminal.attach',
      scope: PEER,
      resource,
      body: { terminalId, expectedGeneration: 2, direction: 'read', fromSequence: '0' },
    })
  )
  if (!reply.ok) throw new Error('grant refused')
  const frames: DevStreamFrame[] = []
  await new Promise<void>((resolve) => {
    router.streams(undefined).connect(reply.value as DevStreamGrant, {
      onFrame: (frame) => frames.push(frame),
      onClose: () => resolve(),
    })
  })
  return frames
}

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

  test('a follow-up keeps its idempotency key on the way to the machine (adea#407)', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const body = { runtimeSessionId: 's', expectedGeneration: 2, action: 'read' }
    const resource = { kind: 'runtime_session', id: 's', generation: 2 }
    await router.execute(
      buildDevCommand({
        operation: 'dev.session.followUps',
        scope: PEER,
        body,
        resource,
        idempotencyKey: 'followup-1',
      })
    )
    // A key the peer protocol cannot carry is left out rather than sent malformed.
    await router.execute(
      buildDevCommand({
        operation: 'dev.session.followUps',
        scope: PEER,
        body,
        resource,
        idempotencyKey: 'k'.repeat(120),
      })
    )
    const execs = host.sent.filter((sent) => sent.operation === 'dev.peer.exec')
    expect(execs.map((exec) => exec.idempotencyKey)).toEqual(['followup-1', undefined])
    expect(execs[0]!.body).toMatchObject({ peerOperation: 'dev.session.followUps' })
  })

  test('restores paired file windows as byte arrays and refuses malformed bytes', async () => {
    const host = shell(() => [machine('live')])
    const worktreeId = crypto.randomUUID()
    const identity = { mtimeNs: '1', size: '3' }
    const path = { worktreeId, rootIdentity: identity, relativePath: 'data.bin' }
    const observedAt = new Date().toISOString()
    let bytes = 'AP9B'
    const router = createPeerRouter({
      self: () => SELF,
      execute: (command) =>
        command.operation === 'dev.peer.exec'
          ? Promise.resolve(
              ok(command, {
                entry: { path, identity, kind: 'file', size: '3', observedAt },
                offset: '0',
                bytes,
                eof: true,
                eol: 'none',
                encoding: 'binary',
              })
            )
          : host.execute(command),
    })
    const command = buildDevCommand({
      operation: 'dev.files.read',
      scope: PEER,
      resource: { kind: 'workspace_root', id: worktreeId, generation: 1 },
      body: { worktreeId, path },
    })
    expect(await router.execute(command)).toMatchObject({
      ok: true,
      value: { bytes: new Uint8Array([0, 255, 65]), eof: true },
    })
    bytes = ''
    expect(await router.execute(command)).toMatchObject({
      ok: true,
      value: { bytes: new Uint8Array(), eof: true },
    })
    bytes = 'AP9'
    expect(await router.execute(command)).toMatchObject({
      ok: false,
      error: { code: 'invalid_state', retryable: false },
    })
  })

  test('seals a paired text save as bounded bytes and keeps its resource binding', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    const worktreeId = crypto.randomUUID()
    const expectedIdentity = { mtimeNs: '1', size: '3' }
    const path = { worktreeId, rootIdentity: expectedIdentity, relativePath: 'note.txt' }
    const resource = { kind: 'workspace_root', id: worktreeId, generation: 1 } as const
    const body = { worktreeId, path, expectedIdentity, eolPolicy: 'preserve' }
    const save = (content: Uint8Array) =>
      router.execute(
        buildDevCommand({
          operation: 'dev.files.write',
          scope: PEER,
          resource,
          body: { ...body, content },
        })
      )
    await save(new TextEncoder().encode('Ä\n'))
    expect(host.peerCalls).toEqual([
      {
        machineId: 'm1',
        peerOperation: 'dev.files.write',
        binding: resource,
        body: { ...body, content: 'w4QK' },
      },
    ])
    expect(await save(new Uint8Array(PEER_FILE_MAX_WRITE_BYTES + 1))).toMatchObject({
      ok: false,
      error: { code: 'limit_exceeded', retryable: false },
    })
    expect(host.peerCalls).toHaveLength(1)
  })

  test('a harness install for a controlled machine runs there, never here (#332)', async () => {
    const host = shell(() => [machine('live')])
    const router = createPeerRouter({ execute: host.execute, self: () => SELF })
    await router.execute(
      buildDevCommand({ operation: 'dev.harness.install', scope: PEER, body: { harnessId: 'pi' } })
    )
    expect(host.sent.some((sent) => sent.operation === 'dev.harness.install')).toBe(false)
    expect(host.peerCalls).toEqual([
      { machineId: 'm1', peerOperation: 'dev.harness.install', body: { harnessId: 'pi' } },
    ])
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

  test.each([undefined, 1, 4])(
    'a terminal write receipt of %s bytes stops queued input without retrying the write',
    async (written) => {
      const host = shell(() => [machine('live')])
      const router = createPeerRouter({
        execute: async (command) => {
          const reply = await host.execute(command)
          if (
            command.operation === 'dev.peer.exec' &&
            (command.body as { peerOperation?: string }).peerOperation === 'peer.terminal.write'
          )
            return ok(command, written === undefined ? {} : { written })
          return reply
        },
        self: () => SELF,
        sleep: async () => undefined,
      })
      const input = await router.execute(
        buildDevCommand({
          operation: 'dev.terminal.input',
          scope: PEER,
          resource: { kind: 'terminal', id: 't1', generation: 2 },
          body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
        })
      )
      if (!input.ok) throw new Error('input grant refused')
      const frames: DevStreamFrame[] = []
      const closed = Promise.withResolvers<void>()
      const socket = router.streams(undefined).connect(input.value as DevStreamGrant, {
        onFrame: (frame) => frames.push(frame),
        onClose: () => closed.resolve(),
      })
      socket.send({
        type: 'input',
        sequence: '0',
        generation: 2,
        bytes: new Uint8Array([97, 98, 99]),
      })
      socket.send({ type: 'input', sequence: '3', generation: 2, bytes: new Uint8Array([13]) })

      await closed.promise
      while (socket.bufferedAmount > 0) await Bun.sleep(1)
      expect(frames.at(-1)).toMatchObject({
        type: 'error',
        error: {
          code: 'remote_unavailable',
          retryable: false,
          message: 'The machine did not confirm all terminal input.',
        },
      })
      expect(
        host.peerCalls.filter(({ peerOperation }) => peerOperation === 'peer.terminal.write')
      ).toHaveLength(1)
    }
  )

  test('keys typed just before a pane is closed still go, before those of the pane opened next', async () => {
    const host = shell(() => [machine('live')])
    const held = Promise.withResolvers<void>()
    const typed: string[] = []
    const router = createPeerRouter({
      execute: async (command) => {
        const body = command.body as { peerOperation?: string; body?: { data?: string } }
        if (body.peerOperation === 'peer.terminal.write') {
          typed.push(atob(body.body!.data!))
          await held.promise
        }
        return host.execute(command)
      },
      self: () => SELF,
      sleep: async () => undefined,
    })
    const pane = async () => {
      const input = await router.execute(
        buildDevCommand({
          operation: 'dev.terminal.input',
          scope: PEER,
          resource: { kind: 'terminal', id: 't1', generation: 2 },
          body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
        })
      )
      if (!input.ok) throw new Error('input grant refused')
      const socket = router
        .streams(undefined)
        .connect(input.value as DevStreamGrant, { onFrame: () => {}, onClose: () => {} })
      const type = (text: string) =>
        socket.send({
          type: 'input',
          sequence: '0',
          generation: 2,
          bytes: new TextEncoder().encode(text),
        })
      return { socket, type }
    }
    const left = await pane()
    left.type('git ')
    while (typed.length < 1) await Bun.sleep(1)
    left.type('push\r')
    left.socket.close(1000, 'disposed')
    const next = await pane()
    next.type('ls\r')
    held.resolve()
    while (left.socket.bufferedAmount + next.socket.bufferedAmount > 0) await Bun.sleep(1)
    expect(typed).toEqual(['git ', 'push\r', 'ls\r'])
  })

  test('keys that fail after their pane was closed are said once; before that the pane says it', async () => {
    const host = shell(() => [machine('live')])
    let answer = Promise.withResolvers<never>()
    const writes: unknown[] = []
    const lost: string[] = []
    const router = createPeerRouter({
      execute: async (command) => {
        if ((command.body as { peerOperation?: string }).peerOperation !== 'peer.terminal.write')
          return host.execute(command)
        writes.push(command.body)
        return answer.promise
      },
      self: () => SELF,
      sleep: async () => undefined,
      onTypingLost: (message) => lost.push(message),
    })
    for (const closedFirst of [true, false]) {
      answer = Promise.withResolvers<never>()
      writes.length = 0
      const input = await router.execute(
        buildDevCommand({
          operation: 'dev.terminal.input',
          scope: PEER,
          resource: { kind: 'terminal', id: 't1', generation: 2 },
          body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
        })
      )
      if (!input.ok) throw new Error('input grant refused')
      const errors: DevStreamFrame[] = []
      const socket = router.streams(undefined).connect(input.value as DevStreamGrant, {
        onFrame: (frame) => {
          if (frame.type === 'error') errors.push(frame)
        },
        onClose: () => {},
      })
      const type = (text: string) =>
        socket.send({
          type: 'input',
          sequence: '0',
          generation: 2,
          bytes: new TextEncoder().encode(text),
        })
      type('git ')
      while (writes.length < 1) await Bun.sleep(1)
      type('push\r')
      if (closedFirst) socket.close(1000, 'disposed')
      answer.reject(new Error('connection lost'))
      while (socket.bufferedAmount > 0) await Bun.sleep(1)
      // What was queued behind it is not sent out of place.
      expect(writes).toHaveLength(1)
      expect(errors).toHaveLength(closedFirst ? 0 : 1)
      expect(lost).toEqual(['ADEA could not confirm whether the keystrokes reached the terminal.'])
    }
  })

  test('a terminal on the machine streams through reads and writes there', async () => {
    const host = shell(() => [machine('live')])
    let loseWriteReply = false
    const router = createPeerRouter({
      execute: async (command) => {
        const reply = await host.execute(command)
        if (
          loseWriteReply &&
          command.operation === 'dev.peer.exec' &&
          (command.body as { peerOperation?: string }).peerOperation === 'peer.terminal.write'
        )
          throw new Error('connection closed after dispatch')
        return reply
      },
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

    const writeFrames: DevStreamFrame[] = []
    const writeClosed = Promise.withResolvers<void>()
    const socket = router.streams(undefined).connect(writeGrant, {
      onFrame: (frame) => writeFrames.push(frame),
      onClose: () => writeClosed.resolve(),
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

    loseWriteReply = true
    socket.send({
      type: 'input',
      sequence: '1',
      generation: 2,
      bytes: new TextEncoder().encode('pwd\r'),
    })
    await writeClosed.promise
    expect(writeFrames.at(-1)).toMatchObject({
      type: 'error',
      error: {
        code: 'remote_unavailable',
        retryable: false,
        message: 'ADEA could not confirm whether the keystrokes reached the terminal.',
      },
    })
    expect(
      host.peerCalls
        .filter((call) => call.peerOperation === 'peer.terminal.write')
        .map((call) => call.body.data)
    ).toEqual([btoa('ls\r'), btoa('pwd\r')])
  })
  test('keys typed while one is on its way to the machine go out together', async () => {
    const host = shell(() => [machine('live')])
    const trips: (() => void)[] = []
    const router = createPeerRouter({
      execute: async (command) => {
        if (command.operation === 'dev.peer.exec')
          await new Promise<void>((arrive) => trips.push(arrive))
        return host.execute(command)
      },
      self: () => SELF,
    })
    const grant = await router.execute(
      buildDevCommand({
        operation: 'dev.terminal.input',
        scope: PEER,
        resource: { kind: 'terminal', id: 't1', generation: 2 },
        body: { terminalId: 't1', expectedGeneration: 2, direction: 'write', fromSequence: '0' },
      })
    )
    if (!grant.ok) throw new Error('grant refused')
    const socket = router.streams(undefined).connect(grant.value as DevStreamGrant, {
      onFrame: () => undefined,
      onClose: () => undefined,
    })
    let sequence = 0
    for (const key of ['l', 's', ' ', '-', 'a', '\r', 'p', 'w', 'd', '\u001b[A']) {
      const bytes = new TextEncoder().encode(key)
      socket.send({ type: 'input', sequence: String(sequence), generation: 2, bytes })
      sequence += bytes.byteLength
    }
    expect(socket.bufferedAmount).toBe(sequence)
    while (socket.bufferedAmount > 0) {
      trips.splice(0).forEach((arrive) => arrive())
      await Bun.sleep(1)
    }
    // Enter and the arrow key keep a write of their own, as they do in a local terminal.
    expect(host.peerCalls.map((call) => atob(call.body.data as string))).toEqual([
      'l',
      's -a',
      '\r',
      'pwd',
      '\u001b[A',
    ])
  })
  test('retries a lost viewer at the same cursor and blanks its unfinished escapes', async () => {
    const cursors: string[] = []
    const delays: number[] = []
    const frames = await readFromPeer(
      (sequence) => {
        cursors.push(sequence)
        if (cursors.length === 1) return { sequence, nextSequence: '3', data: btoa('a\x1b]') }
        if (cursors.length === 2)
          return { sequence, nextSequence: sequence, data: '', closed: 'lost' }
        if (cursors.length === 3) return { sequence, nextSequence: '9', data: btoa('screen') }
        return { sequence, nextSequence: sequence, data: '', closed: 'exited' }
      },
      async (delay) => void delays.push(delay)
    )
    expect(cursors).toEqual(['0', '3', '3', '9'])
    expect(delays).toEqual([500])
    expect(
      frames
        .filter((frame) => frame.type === 'data')
        .map((frame) => [frame.sequence, new TextDecoder().decode(frame.bytes)])
    ).toEqual([
      ['0', 'a'],
      ['1', '\0\0'],
      ['3', 'screen'],
    ])
    expect(frames.at(-1)).toMatchObject({ type: 'close', reason: 'exited' })
  })

  test('reports unavailable output if a lost viewer cannot recover within the read budget', async () => {
    const delays: number[] = []
    const frames = await readFromPeer(
      (sequence) => ({ sequence, nextSequence: sequence, data: '', closed: 'lost' }),
      async (delay) => void delays.push(delay)
    )
    expect(delays).toEqual([500, 1000, 1500])
    expect(frames.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'remote_unavailable', retryable: true },
    })
  })

  test.each([
    { name: 'invalid base64', data: 'a', end: '1' },
    { name: 'incorrect byte span', data: 'YQ==', end: '2' },
  ])('refuses terminal output with $name before emitting bytes', async ({ data, end }) => {
    const frames = await readFromPeer((sequence) => ({
      sequence,
      nextSequence: end,
      data,
      closed: 'exited',
    }))
    expect(frames.some((frame) => frame.type === 'data')).toBe(false)
    expect(frames.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'sequence_gap', retryable: true },
    })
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

const ACCOUNT_PEER: Scope = { ...SELF, runtimeNodeId: '00000000-0000-4000-8000-000000000044' }
const hello = (scope: Scope) => ({
  kind: 'answered' as const,
  status: 200,
  body: { scope, label: 'omarchy', access: 'full' },
})

function account(
  answers: Record<string, (request: { operation: string; body: unknown }) => unknown>,
  machines: AccountPeerMachine[] = [
    { machineId: 'account:node-a', name: 'omarchy', state: 'online' },
    { machineId: 'account:node-self', name: 'This Mac', state: 'online' },
    {
      machineId: 'account:node-off',
      name: 'windows11',
      state: 'offline',
      install: { kind: 'desktop', version: '0.158.0' },
    },
  ]
) {
  const sent: Array<{ machineId: string; operation: string; body: unknown }> = []
  return {
    sent,
    link: {
      machines: async () => machines,
      send: async (machineId: string, request: { operation: string; body: unknown }) => {
        sent.push({ machineId, operation: request.operation, body: request.body })
        const answer = answers[machineId]
        if (!answer) return { kind: 'refused' as const, reason: 'host_offline' as const, code: 'X' }
        return answer(request) as never
      },
    },
  }
}

describe('the person’s machines on their Adea account', () => {
  test('lists them after the direct machines, without this computer or an offline hello', async () => {
    const host = shell(() => [machine('live')])
    const relay = account({
      'account:node-a': (request) =>
        request.operation === 'peer.hello' ? hello(ACCOUNT_PEER) : undefined,
      'account:node-self': () => hello(SELF),
    })
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => relay.link,
    })
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} })
    )
    const items = (reply as { value: { items: PeerMachine[] } }).value.items
    expect(items.map((item) => [item.machineId, item.via, item.grant])).toEqual([
      ['m1', 'direct', 'live'],
      ['account:node-a', 'account', 'live'],
      ['account:node-off', 'account', 'unknown'],
    ])
    expect(items[1]).toMatchObject({ scope: ACCOUNT_PEER, access: 'full', state: 'reachable' })
    // The install it paired as is known from the account even while it is offline.
    expect(items[2]).toMatchObject({
      state: 'unreachable',
      install: { kind: 'desktop', version: '0.158.0' },
    })
    expect(items[1]?.install).toBeUndefined()
    // The offline machine is never asked.
    expect(relay.sent.some((call) => call.machineId === 'account:node-off')).toBe(false)
  })

  test('a machine whose person has not answered is listed as pending', async () => {
    const host = shell(() => [])
    const relay = account({
      'account:node-a': () => ({
        kind: 'refused',
        reason: 'pending',
        code: 'CONTROL_GRANT_PENDING',
      }),
      'account:node-self': () => hello(SELF),
    })
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => relay.link,
    })
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} })
    )
    const items = (reply as { value: { items: PeerMachine[] } }).value.items
    expect(items.find((item) => item.machineId === 'account:node-a')).toMatchObject({
      grant: 'pending',
    })
  })

  test('a machine already paired directly is listed once', async () => {
    const host = shell(() => [machine('live')])
    const relay = account({
      'account:node-a': () => hello(PEER),
      'account:node-self': () => hello(SELF),
    })
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => relay.link,
    })
    const reply = await router.execute(
      buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} })
    )
    const items = (reply as { value: { items: PeerMachine[] } }).value.items
    expect(items.map((item) => item.machineId)).toEqual(['m1', 'account:node-off'])
  })

  test('its records go over the relay, never through the shell', async () => {
    const host = shell(() => [])
    const relay = account({
      'account:node-a': (request) =>
        request.operation === 'peer.hello'
          ? hello(ACCOUNT_PEER)
          : {
              kind: 'answered',
              status: 200,
              body: { ok: true, value: { items: [{ id: 's1' }], observedAt: 'x' } },
            },
      'account:node-self': () => hello(SELF),
    })
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => relay.link,
      nameSession: () => 'Named',
    })
    const sessions = await router.execute(
      buildDevCommand({
        operation: 'dev.peer.sessions',
        scope: SELF,
        body: { machineId: 'account:node-a', projectId: 'p1' },
      })
    )
    expect(sessions).toMatchObject({
      ok: true,
      value: { items: [{ id: 's1', displayName: 'Named' }] },
    })
    expect(relay.sent.at(-1)).toMatchObject({
      machineId: 'account:node-a',
      operation: 'dev.session.list',
      body: { projectId: 'p1' },
    })
    // A command in the machine's own scope is routed by the scope it answered with.
    const list = buildDevCommand({ operation: 'dev.project.list', scope: ACCOUNT_PEER, body: {} })
    expect(await router.execute(list)).toMatchObject({ ok: true, requestId: list.requestId })
    expect(relay.sent.at(-1)).toMatchObject({ operation: 'dev.project.list' })
    expect(host.sent.some((sent) => sent.operation === 'dev.peer.exec')).toBe(false)
  })

  test('a refusal there keeps its meaning here', async () => {
    const host = shell(() => [])
    const relay = account({
      'account:node-a': (request) =>
        request.operation === 'peer.hello'
          ? hello(ACCOUNT_PEER)
          : { kind: 'refused', reason: 'view', code: 'CONTROL_GRANT_VIEW_ONLY' },
      'account:node-self': () => hello(SELF),
    })
    const router = createPeerRouter({
      execute: host.execute,
      self: () => SELF,
      account: () => relay.link,
    })
    await router.execute(buildDevCommand({ operation: 'dev.peer.list', scope: SELF, body: {} }))
    const reply = await router.execute(
      buildDevCommand({
        operation: 'dev.peer.exec',
        scope: SELF,
        body: { machineId: 'account:node-a', peerOperation: 'dev.session.create', body: {} },
      })
    )
    expect(reply).toMatchObject({
      ok: false,
      error: {
        code: 'permission_denied',
        message: 'omarchy lets this computer look, not start work',
      },
    })
  })
})
