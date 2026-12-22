// adea#451: the `immediate` steer adapter over Codex's own app-server (`turn/steer`), against a fake
// server speaking the shapes the follower already reads (native-session.test.ts). The TUI is
// never typed into: the only thing written is one JSON-RPC request on Codex's control socket.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun } from '../../../packages/types/src/dev-runtime'
import type { NativeTranscriptItem } from '../shell/src/dev-runtime/harness/native-transcript'
import {
  codexSteerFailure,
  followCodexAppServer,
} from '../shell/src/dev-runtime/harness/native-session'
import { createSteerCoordinator } from '../shell/src/dev-runtime/harness/steer'
import { codexSteerAdapter } from '../shell/src/dev-runtime/harness/steer-register'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(5)
  }
}

type Request = { id?: number; method: string; params: any }

/** A Codex app-server with one thread whose turn `t1` is running a tool loop. */
function fakeCodex(options: { steer?: 'ok' | 'silent' | 'close' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'adea-steer-codex-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'sock'))
  const socketPath = join(home, 'sock', 'app-server-control.sock')
  const requests: Request[] = []
  let active: string | undefined = 't1'
  let client: { send(data: string): void; close(): void } | undefined
  const notify = (method: string, params: unknown) =>
    client?.send(JSON.stringify({ method, params }))
  const server = Bun.serve({
    unix: socketPath,
    fetch(request, srv) {
      return srv.upgrade(request) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      open(ws) {
        client = ws
      },
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as Request
        requests.push(message)
        if (message.id === undefined) return
        const reply = (body: Record<string, unknown>) =>
          ws.send(JSON.stringify({ id: message.id, ...body }))
        if (message.method === 'initialize') reply({ result: { userAgent: 'codex' } })
        if (message.method === 'thread/resume')
          reply({
            result: {
              thread: {
                id: message.params.threadId,
                turns: [{ id: 't1', status: 'inProgress', items: [] }],
              },
            },
          })
        if (message.method === 'turn/interrupt') {
          if (options.steer === 'silent') return
          if (!active) return reply({ error: { code: -32600, message: 'no active turn' } })
          reply({ result: {} })
        }
        if (message.method === 'turn/steer') {
          if (options.steer === 'silent') return
          if (options.steer === 'close') return ws.close()
          if (!active) return reply({ error: { code: -32600, message: 'no active turn to steer' } })
          if (message.params.expectedTurnId !== active)
            return reply({
              error: {
                code: -32600,
                message: `expected active turn id ${message.params.expectedTurnId} but found ${active}`,
              },
            })
          // Codex takes the input into the running turn: it shows as the person's message, and
          // the agent's next tool action comes after it.
          reply({ result: { turnId: active } })
          const said = message.params.input[0].text
          notify('item/completed', {
            threadId: 'main',
            item: { type: 'userMessage', id: 'steer-1', content: [{ type: 'text', text: said }] },
          })
          notify('item/started', {
            threadId: 'main',
            item: { type: 'commandExecution', id: 'c2', command: 'bun test', status: 'inProgress' },
          })
        }
      },
    },
  })
  cleanups.push(() => server.stop(true))
  const items: NativeTranscriptItem[] = []
  const follower = followCodexAppServer({
    socketPath,
    cwds: ['/w/project'],
    since: Date.now(),
    threadId: 'main',
    retryMs: 20,
    onItem: (item) => items.push(item),
  })
  cleanups.push(() => follower.stop())
  return {
    follower,
    requests,
    items,
    notify,
    end: (turn: string) => {
      active = undefined
      notify('turn/completed', { threadId: 'main', turn: { id: turn, status: 'completed' } })
    },
    start: (turn: string) => {
      active = turn
      notify('turn/started', { threadId: 'main', turn: { id: turn } })
    },
  }
}

const run: HarnessRun = {
  id: 'run-codex',
  scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
  runtimeSessionId: 'session-1',
  installationId: 'inst-codex',
  agentProfile: { id: 'profile-a', version: 1, displayName: 'Coder', capabilityPolicyVersion: 1 },
  terminalId: 'term-1',
  terminalGeneration: 1,
  state: 'working',
  generation: 1,
  version: 3,
}

describe('Codex turn/interrupt (adea#446)', () => {
  test('a stop interrupts exactly the running turn, and says when Codex did not take it', async () => {
    const codex = fakeCodex()
    await until(() => codex.follower.activeTurnId() === 't1')
    expect(await codex.follower.interrupt()).toBe(true)
    expect(codex.requests.find((request) => request.method === 'turn/interrupt')!.params).toEqual({
      threadId: 'main',
      turnId: 't1',
    })
    codex.end('t1')
    await until(() => codex.follower.activeTurnId() === undefined)
    // Between turns there is nothing to stop, and nothing is asked.
    expect(await codex.follower.interrupt()).toBe(true)
    expect(codex.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(1)
    const silent = fakeCodex({ steer: 'silent' })
    await until(() => silent.follower.activeTurnId() === 't1')
    expect(await silent.follower.interrupt(50)).toBe(false)
  })
})

describe('Codex turn/steer', () => {
  test('tracks the running turn from resume and turn notifications', async () => {
    const codex = fakeCodex()
    await until(() => codex.follower.activeTurnId() === 't1')
    codex.end('t1')
    await until(() => codex.follower.activeTurnId() === undefined)
    codex.start('t2')
    await until(() => codex.follower.activeTurnId() === 't2')
  })

  test('sends text only, bound to the expected turn', async () => {
    const codex = fakeCodex()
    await until(() => codex.follower.activeTurnId() === 't1')
    expect(await codex.follower.steer({ expectedTurnId: 't1', text: 'stop, use rg' })).toEqual({
      ok: true,
    })
    const steer = codex.requests.find((request) => request.method === 'turn/steer')!
    expect(steer.params).toEqual({
      threadId: 'main',
      input: [{ type: 'text', text: 'stop, use rg' }],
      expectedTurnId: 't1',
    })
  })

  test('a fast correction lands before the next tool action of the same turn', async () => {
    const codex = fakeCodex()
    await until(() => codex.follower.activeTurnId() === 't1')
    const coordinator = createSteerCoordinator({
      resolveSession: () => ({ generation: 1, archived: false, activeHarnessRunId: run.id }),
      run: () => run,
      adapterFor: () => codexSteerAdapter(codex.follower),
    })
    const shown = await coordinator.execute({
      runtimeSessionId: 'session-1',
      expectedGeneration: 1,
      action: 'read',
    })
    expect(shown.capability).toEqual({ mode: 'immediate', adapter: 'codex-app-server' })
    const started = performance.now()
    const snapshot = await coordinator.execute({
      runtimeSessionId: 'session-1',
      expectedGeneration: 1,
      action: 'send',
      commandId: 'cmd-1',
      sequence: 1,
      mode: 'immediate',
      text: 'Do not touch the lockfile',
      target: shown.target!,
    })
    const ackMs = performance.now() - started
    expect(snapshot.commands[0]).toMatchObject({ state: 'delivered', turnId: 't1' })
    await until(() => codex.items.length >= 2)
    expect(
      codex.items.map((item) =>
        item.kind === 'user' ? 'user' : (item.update as any).sessionUpdate
      )
    ).toEqual(['user', 'tool_call'])
    expect(codex.items[0]).toMatchObject({ kind: 'user', text: 'Do not touch the lockfile' })
    // Submit-to-ack against a local fake server only; never a provider response time.
    expect(ackMs).toBeLessThan(1_000)
    // The session's transcript keeps its identity: the steer joins the same thread and turn.
    expect(codex.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1)
  })

  test('a turn that ended or moved on refuses the steer, and nothing is taken', async () => {
    const codex = fakeCodex()
    await until(() => codex.follower.activeTurnId() === 't1')
    codex.end('t1')
    expect(await codex.follower.steer({ expectedTurnId: 't1', text: 'x' })).toEqual({
      ok: false,
      failure: 'turn_ended',
    })
    codex.start('t2')
    expect(await codex.follower.steer({ expectedTurnId: 't1', text: 'x' })).toEqual({
      ok: false,
      failure: 'turn_mismatch',
    })
  })

  test('a connection lost before the reply is ambiguous, never resent', async () => {
    const codex = fakeCodex({ steer: 'close' })
    await until(() => codex.follower.activeTurnId() === 't1')
    expect(await codex.follower.steer({ expectedTurnId: 't1', text: 'x' })).toEqual({
      ok: false,
      failure: 'ambiguous',
    })
    expect(codex.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1)
  })

  test('an abort while waiting is ambiguous', async () => {
    const codex = fakeCodex({ steer: 'silent' })
    await until(() => codex.follower.activeTurnId() === 't1')
    const controller = new AbortController()
    const pending = codex.follower.steer({
      expectedTurnId: 't1',
      text: 'x',
      signal: controller.signal,
    })
    await until(() => codex.requests.some((request) => request.method === 'turn/steer'))
    controller.abort()
    expect(await pending).toEqual({ ok: false, failure: 'ambiguous' })
  })

  test('error wording is classified without guessing success', () => {
    expect(codexSteerFailure('no active turn to steer')).toBe('turn_ended')
    expect(codexSteerFailure('turn is not running')).toBe('turn_ended')
    expect(codexSteerFailure('expected active turn id t1 but found t2')).toBe('turn_mismatch')
    expect(codexSteerFailure('method not found')).toBe('refused')
  })
})
