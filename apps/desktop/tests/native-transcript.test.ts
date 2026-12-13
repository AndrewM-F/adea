import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  claudeProjectFolder,
  createNativeTranscriptMapper,
  isNativeLogFormat,
  nativeTranscriptFormat,
  nativeTranscriptLocator,
  piSessionFileId,
  piSessionFolder,
  piSessionSuccessor,
  tailNativeTranscript,
  type NativeTranscriptItem,
} from '../shell/src/dev-runtime/harness/native-transcript'

// Shapes as Claude Code 2.1.341 wrote them for `run echo hi` (one tool call, then a reply);
// bookkeeping fields trimmed to the ones the mapper reads.
const claudeLog = [
  { type: 'queue-operation', operation: 'enqueue', content: 'run echo hi' },
  {
    type: 'user',
    uuid: 'u-1',
    isSidechain: false,
    message: { role: 'user', content: 'run echo hi' },
  },
  { type: 'attachment', uuid: 'a-1', attachment: { type: 'date', date: '2026-12-10' } },
  {
    type: 'assistant',
    uuid: 'x-1',
    isSidechain: false,
    message: {
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Let me run it.' }],
      stop_reason: 'tool_use',
    },
  },
  {
    type: 'assistant',
    uuid: 'x-2',
    isSidechain: false,
    message: {
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'echo hi' } }],
      stop_reason: 'tool_use',
    },
  },
  {
    type: 'user',
    uuid: 'u-2',
    isSidechain: false,
    message: {
      role: 'user',
      content: [{ tool_use_id: 'toolu_01', type: 'tool_result', content: 'hi', is_error: false }],
    },
  },
  {
    type: 'assistant',
    uuid: 'x-3',
    isSidechain: false,
    message: {
      id: 'msg_2',
      role: 'assistant',
      content: [{ type: 'text', text: 'It printed **hi**.' }],
      stop_reason: 'end_turn',
    },
  },
  { type: 'last-prompt', lastPrompt: 'run echo hi' },
].map((entry) => JSON.stringify(entry))

const updates = (items: NativeTranscriptItem[]) =>
  items.map((item) =>
    item.kind === 'user'
      ? { user: item.text }
      : item.kind === 'reasoning'
        ? { reasoning: item.text }
        : item.kind === 'settings'
          ? { settings: { modelId: item.modelId, effort: item.effort } }
          : item.update
  )

describe('native transcript families', () => {
  test('each harness with a structured session source has its format; the rest read the screen', () => {
    expect(nativeTranscriptFormat('claude-code')).toBe('claude-code-jsonl')
    expect(nativeTranscriptFormat('pi')).toBe('pi-jsonl')
    expect(nativeTranscriptFormat('gemini')).toBe('gemini-jsonl')
    expect(nativeTranscriptFormat('codex')).toBe('codex-app-server')
    expect(nativeTranscriptFormat('opencode')).toBe('opencode-server')
    for (const family of ['antigravity', 'auggie', 'kiro', undefined])
      expect(nativeTranscriptFormat(family)).toBeUndefined()
    expect(isNativeLogFormat('gemini-jsonl')).toBe(true)
    expect(isNativeLogFormat('codex-app-server')).toBe(false)
  })

  test('folder names follow each CLI', () => {
    expect(claudeProjectFolder('/Users/amf/Developer/Adea/adea')).toBe(
      '-Users-amf-Developer-Adea-adea'
    )
    expect(claudeProjectFolder('/tmp/a.b_c')).toBe('-tmp-a-b-c')
    expect(piSessionFolder('/home/amf/Projects/adea')).toBe('--home-amf-Projects-adea--')
    expect(piSessionFolder('C:\\work\\adea')).toBe('--C--work-adea--')
  })
})

describe('Claude Code log', () => {
  test('maps a turn: the message, text, the tool call and its result, then the end', () => {
    const mapper = createNativeTranscriptMapper('claude-code-jsonl')
    const items = claudeLog.flatMap((line) => mapper.line(line))
    expect(updates(items)).toEqual([
      { user: 'run echo hi' },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'Let me run it.' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'toolu_01',
        title: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'echo hi' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_01',
        status: 'completed',
        rawOutput: 'hi',
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_2',
        content: { type: 'text', text: 'It printed **hi**.' },
      },
    ])
    // The end of the turn waits for the log to go quiet: more blocks of msg_2 may follow.
    expect(updates(mapper.settle())).toEqual([
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    expect(mapper.settle()).toEqual([])
  })

  test('a second text block of one message is set apart', () => {
    const mapper = createNativeTranscriptMapper('claude-code-jsonl')
    const block = (text: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
      })
    const items = [...mapper.line(block('One.')), ...mapper.line(block('Two.'))]
    expect(items.map((item) => (item.kind === 'update' ? item.update['content'] : ''))).toEqual([
      { type: 'text', text: 'One.' },
      { type: 'text', text: '\n\nTwo.' },
    ])
  })

  test("Claude's own bookkeeping is not the person's message; a slash command is", () => {
    const mapper = createNativeTranscriptMapper('claude-code-jsonl')
    const user = (content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content }, ...extra })
    expect(mapper.line(user('hidden', { isMeta: true }))).toEqual([])
    expect(mapper.line(user('<local-command-stdout>ok</local-command-stdout>'))).toEqual([])
    expect(mapper.line(user('x', { isSidechain: true }))).toEqual([])
    expect(
      updates(
        mapper.line(
          user(
            '<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args>opus</command-args>'
          )
        )
      )
    ).toEqual([{ user: '/model opus' }])
    expect(
      updates(mapper.line(user([{ type: 'text', text: '[Request interrupted by user]' }])))
    ).toEqual([{ sessionUpdate: 'prompt_response', stopReason: 'cancelled' }])
    expect(mapper.line('not json')).toEqual([])
  })
})

describe('the model, reasoning level and thoughts the log reports', () => {
  test('Claude Code: each reply names its model and effort; only a change is sent, thoughts once', () => {
    const mapper = createNativeTranscriptMapper('claude-code-jsonl')
    const reply = (id: string, effort: string, content: unknown[]) =>
      JSON.stringify({
        type: 'assistant',
        effort,
        message: { id, model: 'claude-opus-5-5', content, stop_reason: null },
      })
    const items = [
      reply('msg_1', 'high', [
        { type: 'thinking', thinking: 'Count the letters.', signature: 's' },
      ]),
      reply('msg_1', 'high', [{ type: 'thinking', thinking: '', signature: 's' }]),
      reply('msg_1', 'high', [{ type: 'text', text: 'Three.' }]),
      reply('msg_2', 'max', [{ type: 'text', text: 'Again.' }]),
    ].flatMap((line) => mapper.line(line))
    expect(items.filter((item) => item.kind !== 'update')).toEqual([
      { kind: 'settings', modelId: 'claude-opus-5-5', effort: 'high' },
      { kind: 'reasoning', id: 'msg_1.0', text: 'Count the letters.' },
      { kind: 'settings', modelId: 'claude-opus-5-5', effort: 'max' },
    ])
  })

  test('Pi: the model and thinking level lines, and the model each reply names', () => {
    const mapper = createNativeTranscriptMapper('pi-jsonl')
    const items = [
      { type: 'model_change', id: 'a', provider: 'anthropic', modelId: 'claude-sonnet-5' },
      { type: 'thinking_level_change', id: 'b', thinkingLevel: 'high' },
      {
        type: 'message',
        id: 'c',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          content: [{ type: 'text', text: 'Hi.' }],
          stopReason: 'stop',
        },
      },
      { type: 'thinking_level_change', id: 'd', thinkingLevel: 'low' },
    ].flatMap((entry) => mapper.line(JSON.stringify(entry)))
    expect(items.filter((item) => item.kind === 'settings')).toEqual([
      { kind: 'settings', modelId: 'anthropic/claude-sonnet-5' },
      { kind: 'settings', modelId: 'anthropic/claude-sonnet-5', effort: 'high' },
      { kind: 'settings', modelId: 'anthropic/claude-sonnet-5', effort: 'low' },
    ])
  })
})

describe('Pi log', () => {
  test('maps messages, tool calls, results and the stop reason', () => {
    const mapper = createNativeTranscriptMapper('pi-jsonl')
    const lines = [
      { type: 'session', version: 3, id: 'sess', cwd: '/w' },
      { type: 'message', id: 'e1', message: { role: 'user', content: 'list files' } },
      {
        type: 'message',
        id: 'e2',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
          ],
          stopReason: 'toolUse',
        },
      },
      {
        type: 'message',
        id: 'e3',
        message: {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'a\nb' }],
          isError: false,
          durationMs: 12,
        },
      },
      {
        type: 'message',
        id: 'e4',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Two files.' }],
          stopReason: 'stop',
        },
      },
      {
        type: 'message',
        id: 'e5',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'rate limited',
        },
      },
    ].map((entry) => JSON.stringify(entry))
    expect(updates(lines.flatMap((line) => mapper.line(line)))).toEqual([
      { user: 'list files' },
      { reasoning: 'hmm' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'ls' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        rawOutput: 'a\nb',
        durationMs: 12,
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'e4',
        content: { type: 'text', text: 'Two files.' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
      { sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'rate limited' },
    ])
  })
})

describe('finding and following the log', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-native-transcript-'))
    dirs.push(dir)
    return dir
  }

  test("Claude's log is found under CLAUDE_CONFIG_DIR, Pi's by its id suffix", () => {
    const home = scratch()
    const config = join(home, 'claude-config')
    const claudeFile = join(config, 'projects', claudeProjectFolder('/w/p'), 'abc.jsonl')
    const locateClaude = nativeTranscriptLocator('claude-code-jsonl', {
      cwds: ['/w/p'],
      conversationId: 'abc',
      env: { CLAUDE_CONFIG_DIR: config },
      home,
    })
    expect(locateClaude()).toBeUndefined()
    mkdirSync(join(config, 'projects', claudeProjectFolder('/w/p')), { recursive: true })
    writeFileSync(claudeFile, '')
    expect(locateClaude()).toBe(claudeFile)

    const piFolder = join(home, '.pi', 'agent', 'sessions', piSessionFolder('/w/p'))
    mkdirSync(piFolder, { recursive: true })
    writeFileSync(join(piFolder, '2026-12-10T00-00-00-000Z_other.jsonl'), '')
    writeFileSync(join(piFolder, '2026-12-10T00-00-01-000Z_sid.jsonl'), '')
    const locatePi = nativeTranscriptLocator('pi-jsonl', {
      cwds: ['/w/p'],
      conversationId: 'sid',
      env: {},
      home,
    })
    expect(locatePi()).toBe(join(piFolder, '2026-12-10T00-00-01-000Z_sid.jsonl'))
    // An id a path could escape with is never looked for.
    expect(
      nativeTranscriptLocator('pi-jsonl', {
        cwds: ['/w/p'],
        conversationId: '../x',
        env: {},
        home,
      })()
    ).toBeUndefined()
  })

  test('complete lines are read as they are written, a partial one once it ends', async () => {
    const dir = scratch()
    const file = join(dir, 'log.jsonl')
    const lines: string[] = []
    let found = 0
    let quiet = 0
    const tail = tailNativeTranscript({
      locate: () => (Bun.file(file).size > 0 || lines.length > 0 ? file : undefined),
      onFound: () => (found += 1),
      onLine: (line) => lines.push(line),
      onQuiet: () => (quiet += 1),
      pollMs: 10,
    })
    await Bun.sleep(30)
    expect(found).toBe(0)
    writeFileSync(file, '{"a":1}\n{"b"')
    await Bun.sleep(40)
    expect(found).toBe(1)
    expect(lines).toEqual(['{"a":1}'])
    appendFileSync(file, ':2}\n')
    await Bun.sleep(40)
    expect(lines).toEqual(['{"a":1}', '{"b":2}'])
    expect(quiet).toBeGreaterThan(0)
    await tail.stop()
  })

  test('a resumed conversation is read from where its log stood', async () => {
    const dir = scratch()
    const file = join(dir, 'log.jsonl')
    writeFileSync(file, '{"old":1}\n')
    const lines: string[] = []
    const tail = tailNativeTranscript({
      locate: () => file,
      fromEnd: true,
      onLine: (line) => lines.push(line),
      pollMs: 10,
    })
    await Bun.sleep(30)
    appendFileSync(file, '{"new":1}\n')
    await tail.stop()
    expect(lines).toEqual(['{"new":1}'])
  })

  test("a log read again starts at its last recorded line; Pi's model is found in what is skipped", async () => {
    const dir = scratch()
    const file = join(dir, 'log.jsonl')
    const pi = (entry: unknown) => `${JSON.stringify(entry)}\n`
    writeFileSync(
      file,
      pi({ type: 'model_change', id: 'm', provider: 'anthropic', modelId: 'opus' }) +
        pi({ type: 'thinking_level_change', id: 't', thinkingLevel: 'high' }) +
        pi({ type: 'message', id: 'u1', message: { role: 'user', content: 'one' } }) +
        pi({ type: 'message', id: 'u2', message: { role: 'user', content: 'two' } }) +
        pi({ type: 'message', id: 'u3', message: { role: 'user', content: 'three' } })
    )
    const mapper = createNativeTranscriptMapper('pi-jsonl')
    const items: NativeTranscriptItem[] = []
    const tail = tailNativeTranscript({
      locate: () => file,
      recorded: (line) => line.includes('"u1"') || line.includes('"u2"'),
      onSkipped: (line) => mapper.skip(line),
      onStarted: () => items.push(...mapper.settings()),
      onLine: (line) => items.push(...mapper.line(line)),
      pollMs: 10,
    })
    await Bun.sleep(40)
    await tail.stop()
    expect(items).toEqual([
      { kind: 'settings', modelId: 'anthropic/opus', effort: 'high' },
      { kind: 'user', id: 'u2', text: 'two' },
      { kind: 'user', id: 'u3', text: 'three' },
    ])
  })

  test('Pi moved to another file: the one written last since the run started, never one taken', () => {
    const dir = scratch()
    const now = Date.now()
    const at = (name: string, seconds: number) => {
      const file = join(dir, name)
      writeFileSync(file, '{}\n')
      utimesSync(file, new Date(now + seconds * 1000), new Date(now + seconds * 1000))
      return file
    }
    const current = at('2026-12-13T00-00-00-000Z_first.jsonl', 0)
    at('2026-12-01T00-00-00-000Z_before-the-run.jsonl', -120)
    const other = at('2026-12-13T00-02-00-000Z_other-run.jsonl', 30)
    const next = at('2026-12-13T00-01-00-000Z_after-new.jsonl', 20)
    at('notes.txt', 40)
    const successor = piSessionSuccessor({
      folders: [dir, join(dir, 'missing')],
      since: now - 60_000,
      taken: (id) => id === 'other-run',
    })
    expect(successor(current, now)).toBe(next)
    // Nothing newer than the file followed: it stays.
    expect(successor(next, now + 20_000)).toBeUndefined()
    expect(piSessionFileId(other)).toBe('other-run')
    expect(piSessionFileId('2026-12-13T00-00-00-000Z_abc.json')).toBeUndefined()
  })
})

// Shapes as Gemini CLI 0.73 wrote them for `run echo hi`: the reply is written again under its
// id as its tool call is scheduled and then done.
const geminiSession = 'f3a1c2d4-0000-4000-8000-000000000001'
const geminiLog = [
  { sessionId: geminiSession, projectHash: 'p', startTime: '2026-12-10T00:00:00.000Z' },
  { id: 'g0', type: 'user', content: [{ text: '<session_context>cwd</session_context>' }] },
  { id: 'g1', type: 'user', content: [{ text: 'run echo hi' }] },
  {
    id: 'g2',
    type: 'gemini',
    content: '',
    toolCalls: [
      {
        id: 'call-1',
        name: 'run_shell_command',
        displayName: 'Shell',
        args: { command: 'echo hi' },
        status: 'scheduled',
      },
    ],
  },
  {
    id: 'g2',
    type: 'gemini',
    content: '',
    toolCalls: [
      {
        id: 'call-1',
        name: 'run_shell_command',
        displayName: 'Shell',
        args: { command: 'echo hi' },
        status: 'success',
        result: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'run_shell_command',
              response: { output: 'hi' },
            },
          },
        ],
      },
    ],
  },
  {
    id: 'g3',
    type: 'user',
    content: [{ functionResponse: { id: 'call-1', response: { output: 'hi' } } }],
  },
  { $set: { lastUpdated: '2026-12-10T00:00:01.000Z' } },
  { id: 'g4', type: 'gemini', content: 'It printed hi.', thoughts: [] },
].map((entry) => JSON.stringify(entry))

describe('Gemini CLI session file', () => {
  test('maps a turn; the end waits for the next message or quiet', () => {
    const mapper = createNativeTranscriptMapper('gemini-jsonl')
    const items = geminiLog.flatMap((line) => mapper.line(line))
    expect(updates(items)).toEqual([
      { user: 'run echo hi' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Shell',
        status: 'in_progress',
        rawInput: { command: 'echo hi' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        rawOutput: 'hi',
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'g4',
        content: { type: 'text', text: 'It printed hi.' },
      },
    ])
    // Too soon: the CLI may still add a tool call to that reply.
    expect(mapper.settle()).toEqual([])
    // The next message ends the turn at once.
    expect(
      updates(
        mapper.line(JSON.stringify({ id: 'g5', type: 'user', content: [{ text: 'thanks' }] }))
      )
    ).toEqual([{ sessionUpdate: 'prompt_response', stopReason: 'end_turn' }, { user: 'thanks' }])
    expect(
      updates(
        mapper.line(JSON.stringify({ id: 'g6', type: 'info', content: 'Request cancelled.' }))
      )
    ).toEqual([{ sessionUpdate: 'prompt_response', stopReason: 'cancelled' }])
    expect(
      updates(mapper.line(JSON.stringify({ id: 'g7', type: 'error', content: 'quota' })))
    ).toEqual([{ sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'quota' }])
    expect(
      mapper.line(JSON.stringify({ id: 'g8', type: 'info', content: 'Model switched.' }))
    ).toEqual([])
  })

  test('found by the id on its first line, in any project folder', () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-gemini-'))
    try {
      const chats = join(home, '.gemini', 'tmp', 'adea', 'chats')
      mkdirSync(chats, { recursive: true })
      const locate = nativeTranscriptLocator('gemini-jsonl', {
        cwds: ['/w'],
        conversationId: geminiSession,
        env: { GEMINI_CLI_HOME: home },
      })
      expect(locate()).toBeUndefined()
      // Same first 8 characters, another session: not it.
      writeFileSync(
        join(chats, 'session-2026-12-10T00-00-f3a1c2d4.jsonl'),
        `${JSON.stringify({ sessionId: 'f3a1c2d4-ffff-4000-8000-000000000009' })}\n`
      )
      expect(locate()).toBeUndefined()
      const file = join(chats, 'session-2026-12-10T00-01-f3a1c2d4.jsonl')
      writeFileSync(file, `${geminiLog[0]}\n`)
      expect(locate()).toBe(file)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
