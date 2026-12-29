// Chat UI over Codex and OpenCode TUIs: the host follows the session the TUI runs through the
// harness's own local server (native-session.ts). The servers here are fakes speaking the same
// protocol shapes codex-cli 0.176 and opencode 1.19.6 were seen to send.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { NativeTranscriptItem } from '../shell/src/dev-runtime/harness/native-transcript'
import {
  codexControlSocket,
  createCodexThreadMapper,
  createOpenCodeSessionMapper,
  openCodeAnswers,
  openCodePermission,
  openCodeQuestions,
  followCodexAppServer,
  followOpenCodeServer,
  loopbackPort,
  openCodeAuthorization,
  openCodeServesOnPort,
} from '../shell/src/dev-runtime/harness/native-session'
import { harnessApprovalPrompt } from '../shell/src/dev-runtime/harness/acp-approvals'
import { connectLocalWebSocket } from '../shell/src/dev-runtime/harness/ws-unix'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

const updates = (items: readonly NativeTranscriptItem[]) =>
  items.map((item) => (item.kind === 'user' ? { user: item.text } : item.update))

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

describe('Codex app-server', () => {
  test('the control socket lives under CODEX_HOME, else ~/.codex', () => {
    expect(codexControlSocket({ CODEX_HOME: '/x/codex' }, '/home/a')).toBe(
      '/x/codex/app-server-control/app-server-control.sock'
    )
    expect(codexControlSocket({}, '/home/a')).toBe(
      '/home/a/.codex/app-server-control/app-server-control.sock'
    )
  })

  test('maps a turn: the message, streamed reply, a command and the end', () => {
    const mapper = createCodexThreadMapper()
    const items = [
      mapper.notification('item/completed', {
        item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'run echo hi' }] },
      }),
      mapper.notification('item/started', {
        item: { type: 'commandExecution', id: 'c1', command: 'echo hi', status: 'inProgress' },
      }),
      mapper.notification('item/completed', {
        item: {
          type: 'commandExecution',
          id: 'c1',
          command: 'echo hi',
          status: 'completed',
          aggregatedOutput: 'hi\n',
          durationMs: 12,
        },
      }),
      mapper.notification('item/agentMessage/delta', { itemId: 'a1', delta: 'It printed ' }),
      mapper.notification('item/agentMessage/delta', { itemId: 'a1', delta: 'hi' }),
      mapper.notification('item/completed', {
        item: { type: 'agentMessage', id: 'a1', text: 'It printed hi.' },
      }),
      mapper.notification('turn/completed', { turn: { id: 't1', status: 'completed' } }),
    ].flat()
    expect(updates(items)).toEqual([
      { user: 'run echo hi' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'Shell',
        status: 'in_progress',
        rawInput: { command: 'echo hi' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        rawOutput: 'hi\n',
        durationMs: 12,
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a1',
        content: { type: 'text', text: 'It printed ' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a1',
        content: { type: 'text', text: 'hi' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a1',
        content: { type: 'text', text: '.' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
  })

  test('a command that ended with a code other than 0 says which', () => {
    const items = createCodexThreadMapper().notification('item/completed', {
      item: {
        type: 'commandExecution',
        id: 'c1',
        command: "/bin/bash -lc 'rg foo'",
        status: 'failed',
        aggregatedOutput: '',
        exitCode: 1,
      },
    })
    expect(updates(items).at(-1)).toMatchObject({
      toolCallId: 'c1',
      status: 'failed',
      rawOutput: { exit_code: 1, aggregated_output: '' },
    })
  })

  test('history catches up; file changes, failures, interrupts and errors map', () => {
    const mapper = createCodexThreadMapper()
    const items = mapper.history({
      turns: [
        {
          status: 'interrupted',
          items: [
            { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'edit it' }] },
            {
              type: 'fileChange',
              id: 'f1',
              status: 'completed',
              changes: [
                { path: '/w/a.ts', kind: { type: 'update' } },
                { path: '/w/b.ts', kind: { type: 'add' } },
              ],
            },
            {
              type: 'mcpToolCall',
              id: 'm1',
              tool: 'lookup',
              status: 'failed',
              error: { message: 'no' },
            },
          ],
        },
        { status: 'failed', error: { message: 'rate limited' }, items: [] },
      ],
    })
    expect(updates(items)).toEqual([
      { user: 'edit it' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'f1',
        title: 'Edit',
        status: 'in_progress',
        rawInput: { paths: ['/w/a.ts', '/w/b.ts'] },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'f1',
        status: 'completed',
        content: [
          { type: 'diff', path: '/w/a.ts', oldText: '', newText: '' },
          { type: 'diff', path: '/w/b.ts', newText: '' },
        ],
      },
      { sessionUpdate: 'tool_call', toolCallId: 'm1', title: 'lookup', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'm1', status: 'failed', rawOutput: 'no' },
      { sessionUpdate: 'prompt_response', stopReason: 'cancelled' },
      { sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'rate limited' },
    ])
    // Seen again live: nothing twice.
    expect(
      mapper.notification('item/completed', {
        item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [] },
      })
    ).toEqual([])
  })

  test("follows the TUI's thread through the shared server, and leaves others alone", async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-codex-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const socketPath = codexControlSocket({ CODEX_HOME: home })
    mkdirSync(join(home, 'app-server-control'), { recursive: true })
    const since = Date.now()
    const requests: Array<{ method: string; params: unknown }> = []
    let client: { send(text: string): unknown } | undefined
    let rollout = false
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
          const message = JSON.parse(String(raw)) as { id?: number; method: string; params: any }
          requests.push({ method: message.method, params: message.params })
          if (message.id === undefined) return
          if (message.method === 'initialize')
            ws.send(JSON.stringify({ id: message.id, result: { userAgent: 'codex' } }))
          if (message.method === 'thread/resume')
            ws.send(
              JSON.stringify(
                rollout
                  ? {
                      id: message.id,
                      result: {
                        thread: {
                          id: message.params.threadId,
                          turns: [
                            {
                              status: 'inProgress',
                              items: [
                                {
                                  type: 'userMessage',
                                  id: 'u1',
                                  content: [{ type: 'text', text: 'hi' }],
                                },
                              ],
                            },
                          ],
                        },
                      },
                    }
                  : {
                      id: message.id,
                      error: { code: -32600, message: 'no rollout found for thread' },
                    }
              )
            )
        },
      },
    })
    cleanups.push(() => server.stop(true))

    const items: NativeTranscriptItem[] = []
    const conversations: string[] = []
    let found = 0
    const follower = followCodexAppServer({
      socketPath,
      cwds: ['/w/project'],
      since,
      retryMs: 20,
      onFound: () => found++,
      onConversation: (id) => conversations.push(id),
      onItem: (item) => items.push(item),
    })
    cleanups.push(() => follower.stop())
    await until(() => requests.some((request) => request.method === 'initialized'))

    const thread = (id: string, extra: Record<string, unknown> = {}) => ({
      thread: {
        id,
        cwd: '/w/project',
        ephemeral: false,
        createdAt: Math.floor(since / 1000),
        ...extra,
      },
    })
    // Not the TUI's: another folder, a sub-agent, an ephemeral one, an older one.
    notify('thread/started', thread('other', { cwd: '/w/else' }))
    notify('thread/started', thread('sub', { parentThreadId: 'main' }))
    notify('thread/started', thread('eph', { ephemeral: true }))
    notify('thread/started', thread('old', { createdAt: Math.floor(since / 1000) - 600 }))
    notify('thread/started', thread('main'))
    await until(() => conversations.length > 0)
    expect(conversations).toEqual(['main'])
    // No turn yet: reopening waits for the first.
    await until(() => requests.some((request) => request.method === 'thread/resume'))
    expect(found).toBe(0)
    rollout = true
    notify('turn/started', { threadId: 'main', turn: { id: 't1' } })
    await until(() => found === 1)
    notify('item/agentMessage/delta', { threadId: 'other', itemId: 'x', delta: 'not ours' })
    notify('item/agentMessage/delta', { threadId: 'main', itemId: 'a1', delta: 'Hello' })
    // An approval request is for the TUI: never answered here.
    client?.send(
      JSON.stringify({
        id: 99,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'main' },
      })
    )
    notify('turn/completed', { threadId: 'main', turn: { id: 't1', status: 'completed' } })
    await until(() => items.length === 3)
    expect(updates(items)).toEqual([
      { user: 'hi' },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a1',
        content: { type: 'text', text: 'Hello' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    await follower.stop()
    await until(() => requests.some((request) => request.method === 'thread/unsubscribe'))
    expect(
      requests
        .filter((request) => request.method === 'thread/resume')
        .every((request) => (request.params as { threadId: string }).threadId === 'main')
    ).toBe(true)
    expect(requests.some((request) => (request as { method: string }).method === undefined)).toBe(
      false
    )
  })

  test('waits for the server the TUI starts', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-codex-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const items: NativeTranscriptItem[] = []
    const follower = followCodexAppServer({
      socketPath: codexControlSocket({ CODEX_HOME: home }),
      cwds: ['/w'],
      since: 0,
      retryMs: 20,
      onItem: (item) => items.push(item),
    })
    await Bun.sleep(80)
    await follower.stop()
    expect(items).toEqual([])
  })
})

describe('local WebSocket over a unix socket', () => {
  test('round-trips text, including a frame over 64 KiB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-ws-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 's.sock')
    const server = Bun.serve({
      unix: path,
      fetch: (request, srv) =>
        srv.upgrade(request) ? undefined : new Response('', { status: 400 }),
      websocket: { message: (ws, raw) => void ws.send(`echo:${String(raw)}`) },
    })
    cleanups.push(() => server.stop(true))
    const got: string[] = []
    let closed = false
    const socket = connectLocalWebSocket(path, {
      open: () => {
        socket.send('hi')
        socket.send('x'.repeat(70_000))
      },
      message: (text) => got.push(text),
      close: () => {
        closed = true
      },
    })
    await until(() => got.length === 2)
    expect(got[0]).toBe('echo:hi')
    expect(got[1]).toBe(`echo:${'x'.repeat(70_000)}`)
    socket.close()
    await until(() => closed)
  })
})

describe('OpenCode server', () => {
  test('1.x TUIs serve on --port; the password is basic auth for "opencode"', () => {
    expect(openCodeServesOnPort('1.19.6')).toBe(true)
    expect(openCodeServesOnPort('opencode v1.2.0')).toBe(true)
    expect(openCodeServesOnPort('0.15.1')).toBe(false)
    expect(openCodeServesOnPort('2.0.0')).toBe(false)
    expect(openCodeServesOnPort(undefined)).toBe(false)
    expect(openCodeAuthorization('pw')).toBe(`Basic ${btoa('opencode:pw')}`)
  })

  test('maps events: the message, streamed text, a tool, the end; other sessions are ignored', () => {
    let id: string | undefined = 's1'
    const mapper = createOpenCodeSessionMapper(() => id)
    const events: Array<[string, Record<string, unknown>]> = [
      ['message.updated', { info: { id: 'm1', role: 'user', sessionID: 's1' } }],
      [
        'message.part.updated',
        { part: { id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'run ls' } },
      ],
      ['message.updated', { info: { id: 'm2', role: 'assistant', sessionID: 's1' } }],
      [
        'message.part.updated',
        { part: { id: 'p2', messageID: 'm2', sessionID: 's1', type: 'step-start' } },
      ],
      [
        'message.part.updated',
        {
          part: {
            id: 't1',
            messageID: 'm2',
            sessionID: 's1',
            type: 'tool',
            tool: 'bash',
            callID: 'call_1',
            state: { status: 'pending' },
          },
        },
      ],
      [
        'message.part.updated',
        {
          part: {
            id: 't1',
            messageID: 'm2',
            sessionID: 's1',
            type: 'tool',
            tool: 'bash',
            callID: 'call_1',
            state: { status: 'running', input: { command: 'ls' } },
          },
        },
      ],
      [
        'message.part.updated',
        {
          part: {
            id: 't1',
            messageID: 'm2',
            sessionID: 's1',
            type: 'tool',
            tool: 'bash',
            callID: 'call_1',
            state: {
              status: 'completed',
              input: { command: 'ls' },
              output: 'a\n',
              time: { start: 10, end: 25 },
            },
          },
        },
      ],
      [
        'message.updated',
        {
          info: {
            id: 'm2',
            role: 'assistant',
            sessionID: 's1',
            finish: 'tool-calls',
            time: { completed: 1 },
          },
        },
      ],
      ['message.updated', { info: { id: 'm3', role: 'assistant', sessionID: 's1' } }],
      [
        'message.part.updated',
        { part: { id: 'p3', messageID: 'm3', sessionID: 's1', type: 'text', text: '' } },
      ],
      ['message.part.delta', { sessionID: 's1', partID: 'p3', field: 'text', delta: 'One ' }],
      ['message.part.delta', { sessionID: 'other', partID: 'p3', field: 'text', delta: 'nope' }],
      ['message.part.delta', { sessionID: 's1', partID: 'p3', field: 'text', delta: 'file.' }],
      [
        'message.part.updated',
        {
          part: {
            id: 'p3',
            messageID: 'm3',
            sessionID: 's1',
            type: 'text',
            text: 'One file.',
            time: { end: 2 },
          },
        },
      ],
      [
        'message.updated',
        {
          info: {
            id: 'm3',
            role: 'assistant',
            sessionID: 's1',
            finish: 'stop',
            time: { completed: 2 },
          },
        },
      ],
      [
        'message.updated',
        {
          info: {
            id: 'm3',
            role: 'assistant',
            sessionID: 's1',
            finish: 'stop',
            time: { completed: 2 },
          },
        },
      ],
    ]
    const items = events.flatMap(([type, properties]) => mapper.event(type, properties))
    expect(updates(items)).toEqual([
      { user: 'run ls' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'ls' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'completed',
        rawOutput: 'a\n',
        durationMs: 15,
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'p3',
        content: { type: 'text', text: 'One ' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'p3',
        content: { type: 'text', text: 'file.' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    id = undefined
    expect(
      mapper.event('message.updated', { info: { id: 'm9', role: 'user', sessionID: 's1' } })
    ).toEqual([])
  })

  test('history: a cancelled turn and a failed one', () => {
    const mapper = createOpenCodeSessionMapper(() => 's1')
    const items = mapper.history([
      {
        info: { id: 'm1', role: 'user', sessionID: 's1' },
        parts: [{ id: 'p1', messageID: 'm1', type: 'text', text: 'go' }],
      },
      {
        info: {
          id: 'm2',
          role: 'assistant',
          sessionID: 's1',
          error: { name: 'MessageAbortedError' },
        },
        parts: [],
      },
      {
        info: { id: 'm3', role: 'user', sessionID: 's1' },
        parts: [{ id: 'p3', messageID: 'm3', type: 'text', text: 'again' }],
      },
      {
        info: {
          id: 'm4',
          role: 'assistant',
          sessionID: 's1',
          error: { name: 'APIError', data: { message: 'quota' } },
        },
        parts: [],
      },
      {
        info: { id: 'm5', role: 'user', sessionID: 'other' },
        parts: [{ id: 'p5', messageID: 'm5', type: 'text', text: 'not ours' }],
      },
    ])
    expect(updates(items)).toEqual([
      { user: 'go' },
      { sessionUpdate: 'prompt_response', stopReason: 'cancelled' },
      { user: 'again' },
      { sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'quota' },
    ])
  })

  test("finds the TUI's session behind the password, catches up and follows the stream", async () => {
    const port = await loopbackPort()
    const since = Date.now()
    const auth = openCodeAuthorization('secret')
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const seen: string[] = []
    let stops = true
    const encoder = new TextEncoder()
    const send = (event: unknown) => {
      for (const stream of streams)
        stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    }
    const server = Bun.serve({
      port,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url)
        seen.push(url.pathname)
        if (request.headers.get('authorization') !== auth) return new Response('', { status: 401 })
        if (url.pathname === '/event')
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                streams.add(controller)
                // As OpenCode does: the stream opens with this event.
                controller.enqueue(
                  encoder.encode(`data: {"type":"server.connected","properties":{}}\n\n`)
                )
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          )
        if (url.pathname === '/session')
          return Response.json([
            { id: 'old', directory: '/w', time: { created: since - 60_000 } },
            { id: 'child', directory: '/w', parentID: 'ses_1', time: { created: since + 1 } },
            { id: 'else', directory: '/other', time: { created: since + 1 } },
            { id: 'ses_1', directory: '/w', time: { created: since + 2 } },
          ])
        if (url.pathname === '/session/ses_1/message')
          return Response.json([
            {
              info: { id: 'm1', role: 'user', sessionID: 'ses_1' },
              parts: [{ id: 'p1', messageID: 'm1', type: 'text', text: 'hello' }],
            },
          ])
        if (url.pathname === '/session/ses_1/abort' && request.method === 'POST')
          return Response.json(true, { status: stops ? 200 : 500 })
        return new Response('', { status: 404 })
      },
    })
    cleanups.push(() => server.stop(true))
    const items: NativeTranscriptItem[] = []
    const conversations: string[] = []
    let found = 0
    const follower = followOpenCodeServer({
      port,
      password: 'secret',
      cwds: ['/w'],
      since,
      retryMs: 20,
      onFound: () => found++,
      onConversation: (id) => conversations.push(id),
      onItem: (item) => items.push(item),
    })
    cleanups.push(() => follower.stop())
    await until(() => found === 1 && items.length === 1)
    expect(conversations).toEqual(['ses_1'])
    send({
      type: 'message.updated',
      properties: { info: { id: 'm2', role: 'assistant', sessionID: 'ses_1' } },
    })
    send({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'p2',
          messageID: 'm2',
          sessionID: 'ses_1',
          type: 'text',
          text: 'Hi.',
          time: { end: 1 },
        },
      },
    })
    send({
      type: 'message.updated',
      properties: {
        info: {
          id: 'm2',
          role: 'assistant',
          sessionID: 'ses_1',
          finish: 'stop',
          time: { completed: 1 },
        },
      },
    })
    await until(() => items.length === 3)
    expect(updates(items)).toEqual([
      { user: 'hello' },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'p2',
        content: { type: 'text', text: 'Hi.' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    expect(seen).toContain('/event')
    // Stop ends the turn through the server, so the TUI stays open.
    expect(await follower.interrupt()).toBe(true)
    expect(seen.at(-1)).toBe('/session/ses_1/abort')
    stops = false
    expect(await follower.interrupt()).toBe(false)
  })

  test('a session made while the stream is open is adopted from its event', async () => {
    const port = await loopbackPort()
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const encoder = new TextEncoder()
    const server = Bun.serve({
      port,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === '/event')
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                streams.add(controller)
                controller.enqueue(
                  encoder.encode(`data: {"type":"server.connected","properties":{}}\n\n`)
                )
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          )
        if (url.pathname === '/session') return Response.json([])
        return Response.json([])
      },
    })
    cleanups.push(() => server.stop(true))
    const conversations: string[] = []
    const follower = followOpenCodeServer({
      port,
      password: 'p',
      cwds: ['/w'],
      retryMs: 20,
      onConversation: (id) => conversations.push(id),
      onItem: () => {},
    })
    cleanups.push(() => follower.stop())
    await until(() => streams.size === 1)
    for (const stream of streams)
      stream.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ type: 'session.created', properties: { info: { id: 'ses_9', directory: '/w', time: { created: Date.now() } } } })}\n\n`
        )
      )
    await until(() => conversations.length === 1)
    expect(conversations).toEqual(['ses_9'])
  })

  test('a request the starting server never answers is made again', async () => {
    const encoder = new TextEncoder()
    let streams = 0
    const doFetch = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/session')
        return Response.json([{ id: 'ses_1', directory: '/w', time: { created: Date.now() } }])
      if (path !== '/event') return Response.json([])
      streams += 1
      if (streams === 1)
        return await new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        )
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) =>
            controller.enqueue(encoder.encode('data: {"type":"server.connected"}\n\n')),
        })
      )
    }) as typeof fetch
    const conversations: string[] = []
    const follower = followOpenCodeServer({
      port: 1,
      password: 'p',
      cwds: ['/w'],
      retryMs: 10,
      answerMs: 50,
      fetch: doFetch,
      onConversation: (id) => conversations.push(id),
      onItem: () => {},
    })
    cleanups.push(() => follower.stop())
    await until(() => conversations.length === 1)
    // An answered stream stays open, however long it is quiet.
    await Bun.sleep(120)
    expect(streams).toBe(2)
  })

  test('a permission reads in the words an approval shows', () => {
    const prompt = (asked: Record<string, unknown>) =>
      harnessApprovalPrompt(openCodePermission({ id: 'per_1', ...asked })?.toolCall, '/w')
    expect(
      prompt({ permission: 'bash', patterns: ['ls *'], metadata: { command: 'ls -la' } })
    ).toBe('Run ls -la')
    expect(prompt({ permission: 'edit', patterns: ['/w/a.ts', '/w/b.ts'] })).toBe(
      'Edit a.ts and 1 more'
    )
    expect(prompt({ permission: 'webfetch', patterns: ['https://a.test'], metadata: {} })).toBe(
      'Fetch https://a.test'
    )
    expect(prompt({ permission: 'external_directory', patterns: ['/etc/*'] })).toBe(
      'external_directory with {"patterns":["/etc/*"]}'
    )
    expect(openCodePermission({ id: '../x', permission: 'bash' })).toBeUndefined()
  })

  test('questions are read whole or left to the TUI, and answered by their labels', () => {
    const option = (label: string, description = '') => ({ label, description })
    const read = (...questions: unknown[]) => openCodeQuestions({ id: 'que_1', questions })
    const several = read(
      { question: 'Which database?', options: [option('Postgres', 'A server'), option('SQLite')] },
      { question: 'Which extras?', multiple: true, custom: false, options: [option('Auth')] },
      { question: 'What name?', options: [] }
    )!
    expect(several.questions).toEqual([
      {
        id: 'q0',
        kind: 'choice',
        prompt: 'Which database?',
        required: false,
        multiple: false,
        options: [
          { id: 'o0', label: 'Postgres', description: 'A server' },
          { id: 'o1', label: 'SQLite' },
        ],
        allowText: true,
      },
      {
        id: 'q1',
        kind: 'choice',
        prompt: 'Which extras?',
        required: false,
        multiple: true,
        options: [{ id: 'o0', label: 'Auth' }],
      },
      { id: 'q2', kind: 'text', prompt: 'What name?', required: false },
    ])
    expect(
      openCodeAnswers(several.questions, [
        { questionId: 'q2', text: 'My app' },
        { questionId: 'q0', optionIds: ['o1'] },
        { questionId: 'q1', skipped: true },
      ])
    ).toEqual([['SQLite'], [], ['My app']])
    // A lone choice is only ever answered.
    const lone = { question: 'Which?', options: [option('One'), option('Two')] }
    expect(read(lone)?.questions[0]?.required).toBe(true)

    expect(read()).toBeUndefined()
    expect(read(lone, { question: ' ', options: [option('One')] })).toBeUndefined()
    expect(read({ question: 'Which?', options: [option('One'), option('')] })).toBeUndefined()
    expect(read({ question: 'Which?', options: [], custom: false })).toBeUndefined()
    expect(openCodeQuestions({ id: '../x', questions: [lone] })).toBeUndefined()
  })
})
