import { describe, expect, test } from 'bun:test'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

import {
  modifiedInput,
  openRemoteTerminal,
  pasteInput,
  pasteNeedsConfirmation,
  terminalInputChunks,
  touchKeyInput,
  type RemoteTerminalState,
} from '../src/lib/remote-terminal'

const encode = (text: string) => btoa(text)
const settle = async (until: () => boolean) => {
  for (let turn = 0; turn < 500 && !until(); turn += 1)
    await new Promise((done) => setTimeout(done, 0))
  expect(until()).toBe(true)
}

/** A machine that answers terminal reads from a script, then holds the next read open. */
function machine(script: readonly (string | Error | { closed: 'exited' | 'lost' })[]) {
  const requests: PeerDevRequest[] = []
  const queue = [...script]
  let sequence = 0n
  let written: number | Error | undefined
  const send = async (request: PeerDevRequest): Promise<unknown> => {
    requests.push(request)
    if (request.operation === 'peer.terminal.write') {
      if (written instanceof Error) throw written
      return { written: written ?? atob(String(request.body.data)).length }
    }
    if (request.operation !== 'peer.terminal.read') return {}
    const next = queue.shift()
    if (next === undefined) return new Promise(() => undefined)
    if (next instanceof Error) throw next
    const from = sequence.toString()
    if (typeof next === 'object')
      return { sequence: from, nextSequence: from, data: '', closed: next.closed }
    sequence += BigInt(next.length)
    return { sequence: from, nextSequence: sequence.toString(), data: encode(next) }
  }
  return {
    send,
    requests,
    push: (...more: typeof script) => queue.push(...more),
    confirm: (value: number | Error) => (written = value),
    reads: () =>
      requests
        .filter((request) => request.operation === 'peer.terminal.read')
        .map((request) => request.body.fromSequence),
    writes: () =>
      requests
        .filter((request) => request.operation === 'peer.terminal.write')
        .map((request) => atob(String(request.body.data))),
  }
}

function open(host: ReturnType<typeof machine>) {
  let output = ''
  const states: RemoteTerminalState[] = []
  const reasons: (string | undefined)[] = []
  const failures: string[] = []
  const terminal = openRemoteTerminal({
    send: host.send,
    terminal: { id: 't', generation: 3 },
    onOutput: (bytes) => (output += new TextDecoder().decode(bytes)),
    onState: (state, why) => {
      states.push(state)
      reasons.push(why)
    },
    onWriteFailed: (message) => failures.push(message),
    wait: async () => undefined,
  })
  return { terminal, output: () => output, states, reasons, failures }
}

const refusal = (code: string, message: string) => Object.assign(new Error(message), { code })

describe('a remote terminal', () => {
  test('follows output by sequence and ends when its program exits', async () => {
    const host = machine(['hello ', 'world', { closed: 'exited' }])
    const page = open(host)
    await settle(() => page.states.at(-1) === 'ended')
    expect(page.output()).toBe('hello world')
    expect(host.reads()).toEqual(['0', '6', '11'])
    expect(page.states).toEqual(['connecting', 'live', 'ended'])
  })

  test('an interrupted stream reads on from the last byte and never opens another terminal', async () => {
    const host = machine([
      'one',
      refusal('remote_unavailable', 'cannot be reached'),
      { closed: 'lost' },
      'two',
    ])
    const page = open(host)
    await settle(() => page.output() === 'onetwo')
    expect(host.reads().slice(0, 4)).toEqual(['0', '3', '3', '3'])
    expect(page.states).toEqual(['connecting', 'live', 'reconnecting', 'live'])
    expect(new Set(host.requests.map((request) => request.operation))).toEqual(
      new Set(['peer.terminal.read'])
    )
    page.terminal.close()
  })

  test('keys typed just before leaving are still sent, and one that was not confirmed is said', async () => {
    const held = Promise.withResolvers<void>()
    const typed: string[] = []
    const failures: string[] = []
    const terminal = openRemoteTerminal({
      send: async (request) => {
        if (request.operation !== 'peer.terminal.write') return new Promise(() => undefined)
        const text = atob(String(request.body.data))
        typed.push(text)
        await held.promise
        if (text === 'c') throw new Error('Studio did not answer.')
        return { written: text.length }
      },
      terminal: { id: 't', generation: 3 },
      onOutput: () => undefined,
      onState: () => undefined,
      onWriteFailed: (message) => failures.push(message),
    })
    for (const key of ['a', 'b', 'c']) terminal.write(key)
    await settle(() => typed.length === 1)
    terminal.close()
    held.resolve()
    await settle(() => failures.length === 1)
    expect(typed).toEqual(['a', 'b', 'c'])
    expect(failures).toEqual(['Studio did not answer.'])
  })

  test('a revoked browser or a replaced terminal stops at once, with the machine’s words', async () => {
    for (const code of ['permission_denied', 'stale_generation']) {
      const host = machine(['a', refusal(code, 'no longer yours')])
      const page = open(host)
      await settle(() => page.states.at(-1) === 'lost')
      expect(page.reasons.at(-1)).toBe('no longer yours')
      expect(host.reads()).toHaveLength(2)
    }
  })

  test('gives up after repeated failures, and Retry reads on from the same byte', async () => {
    const down = refusal('remote_unavailable', 'cannot be reached')
    const host = machine(['abc', ...Array.from({ length: 7 }, () => down)])
    const page = open(host)
    await settle(() => page.states.at(-1) === 'lost')
    expect(host.reads()).toHaveLength(8)
    host.push('def')
    page.terminal.retry()
    await settle(() => page.output() === 'abcdef')
    expect(page.states.at(-1)).toBe('live')
    page.terminal.close()
  })

  test('a hidden page reads nothing', async () => {
    const host = machine([])
    const page = open(host)
    await settle(() => host.reads().length === 1)
    page.terminal.pause(true)
    await new Promise((done) => setTimeout(done, 5))
    expect(host.reads()).toHaveLength(1)
    host.push('back')
    page.terminal.pause(false)
    await settle(() => page.output() === 'back')
    page.terminal.close()
  })

  test('writes in order; an unconfirmed write is never resent and drops what was behind it', async () => {
    const host = machine([])
    const page = open(host)
    page.terminal.write('ls')
    page.terminal.write('\r')
    await settle(() => host.writes().length === 2)
    expect(host.writes()).toEqual(['ls', '\r'])
    host.confirm(new Error('no answer'))
    page.terminal.write('rm ')
    page.terminal.write('-rf')
    await settle(() => page.failures.length === 1)
    await new Promise((done) => setTimeout(done, 5))
    expect(host.writes()).toEqual(['ls', '\r', 'rm '])
    page.terminal.close()
  })

  test('a resize names the generation and sends only the last size', async () => {
    const host = machine([])
    const page = open(host)
    page.terminal.resize(40, 20)
    page.terminal.resize(41, 20)
    page.terminal.resize(60, 12)
    page.terminal.resize(60, 12)
    await settle(
      () => host.requests.filter((r) => r.operation === 'dev.terminal.resize').length === 2
    )
    const last = host.requests.findLast((r) => r.operation === 'dev.terminal.resize')!
    expect(last.body).toEqual({ terminalId: 't', expectedGeneration: 3, cols: 60, rows: 12 })
    expect(last.resource).toEqual({ kind: 'terminal', id: 't', generation: 3 })
    page.terminal.close()
  })

  test('output that would act on this phone is blanked before it is shown', async () => {
    const host = machine(['a\u001b]52;c;ZXZpbA==\u0007b', { closed: 'exited' }])
    const page = open(host)
    await settle(() => page.states.at(-1) === 'ended')
    expect(page.output()).not.toContain('ZXZpbA')
    expect(page.output().replaceAll('\u0000', '')).toBe('ab')
  })
})

describe('touch input', () => {
  test('keys follow the cursor mode of the program', () => {
    expect(touchKeyInput('up', false)).toBe('\u001b[A')
    expect(touchKeyInput('up', true)).toBe('\u001bOA')
    expect(touchKeyInput('esc', true)).toBe('\u001b')
  })

  test('sticky Ctrl and Alt change only the first character', () => {
    expect(modifiedInput('c', { ctrl: true, alt: false })).toBe('\u0003')
    expect(modifiedInput('[', { ctrl: true, alt: false })).toBe('\u001b')
    expect(modifiedInput('b', { ctrl: false, alt: true })).toBe('\u001bb')
    expect(modifiedInput('cd', { ctrl: true, alt: false })).toBe('\u0003d')
    expect(modifiedInput('x', { ctrl: false, alt: false })).toBe('x')
  })

  test('a paste of several lines asks first, and cannot end its own bracket', () => {
    expect(pasteNeedsConfirmation('ls -la')).toBe(false)
    expect(pasteNeedsConfirmation('ls\n')).toBe(true)
    expect(pasteNeedsConfirmation('a\nb')).toBe(true)
    expect(pasteInput('a\r\nb\u001b[201~rm', true)).toBe('\u001b[200~a\rb[201~rm\u001b[201~')
    expect(pasteInput('a\tb\u0003', false)).toBe('a\tb')
  })

  test('long input is cut between characters', () => {
    const chunks = terminalInputChunks('é'.repeat(9000))
    expect(chunks.length).toBe(2)
    expect(
      chunks.map((chunk) => new TextDecoder('utf-8', { fatal: true }).decode(chunk)).join('')
    ).toBe('é'.repeat(9000))
  })
})
