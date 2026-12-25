import { expect, test } from 'bun:test'
import { RoamError, type RoamConnection, type RoamWatchHandlers } from '@adea-ai/types/roam/core'
import type { RoamTerminalEvent, RoamTerminalOps } from '@adea-ai/types/roam/terminals'

import { roamTerminalConnect } from '../../src/roam/terminal-stream'

type Call = { op: string; input: Record<string, unknown> }
type Connect = ReturnType<typeof roamTerminalConnect>
type Frame = Parameters<Parameters<Connect>[0]['onFrame']>[0]

const base64 = (text: string) => btoa(text)
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

function attach(respond: (call: Call) => unknown = () => undefined) {
  const calls: Call[] = []
  const frames: Frame[] = []
  const seen: unknown[] = []
  let watch: RoamWatchHandlers<RoamTerminalEvent> | undefined
  let stopped = 0
  let closes = 0
  const roam = {
    call: async (op: string, input: Call['input']) => {
      calls.push({ op, input })
      return respond({ op, input })
    },
    watch: (_op: string, _input: unknown, handlers: typeof watch) => {
      watch = handlers
      return () => (stopped += 1)
    },
  } as unknown as RoamConnection<RoamTerminalOps>
  const connect = roamTerminalConnect(
    roam,
    { session: 's', terminal: 't' },
    {
      onAccess: (access) => seen.push(access),
      onGrid: (size) => seen.push(size ?? 'own size'),
      onEnded: (code) => seen.push({ ended: code }),
      onInputLost: () => seen.push('input lost'),
      onFailed: (error) => seen.push(error.code),
    }
  )
  const socket = connect(
    { onFrame: (frame) => frames.push(frame), onClose: () => (closes += 1) },
    { fromSequence: '7', size: { cols: 100, rows: 30 } }
  )
  const emit = (...events: RoamTerminalEvent[]) => {
    for (const event of events) watch!.onEvent(event)
  }
  const type = (text: string) =>
    socket.send({
      type: 'input',
      sequence: '0',
      generation: 1,
      bytes: new TextEncoder().encode(text),
    })
  const typed = () =>
    calls
      .filter((call) => call.op === 'terminals.input')
      .map((call) => atob(String(call.input.data)))
  return {
    calls,
    frames,
    seen,
    socket,
    emit,
    type,
    typed,
    end: (error?: RoamError) => watch!.onEnd?.(error),
    stopped: () => stopped,
    closes: () => closes,
  }
}

const attached = (access: 'use' | 'watch' = 'use'): RoamTerminalEvent => ({
  type: 'attached',
  attachment: 'a1',
  access,
})
const snapshot = (link: number, text: string): RoamTerminalEvent => ({
  type: 'snapshot',
  link,
  cols: 80,
  rows: 24,
  data: base64(text),
})

test('continues the asked sequence and draws a snapshot on a cleared screen', () => {
  const view = attach()
  view.emit(attached(), snapshot(1, 'hi'), { type: 'output', link: 1, data: base64('!') })
  expect(view.frames[0]).toMatchObject({ type: 'opened', nextSequence: '7' })
  expect(
    view.frames.slice(1).map((frame) => {
      return frame.type === 'data' && [frame.sequence, new TextDecoder().decode(frame.bytes)]
    })
  ).toEqual([
    ['7', '\x1bchi'],
    ['8', '!'],
  ])
})

test('keys go one call at a time, in order, and only after the screen is in', async () => {
  let release: (() => void) | undefined
  const view = attach(({ op }) =>
    op === 'terminals.input' ? new Promise<void>((resolve) => (release = resolve)) : undefined
  )
  view.emit(attached())
  view.type('a')
  await settle()
  expect(view.typed()).toEqual([])
  view.emit(snapshot(1, ''), { type: 'driving', drive: 1 })
  await settle()
  view.type('b')
  view.type('c')
  await settle()
  expect(view.typed()).toEqual(['a'])
  release?.()
  await settle()
  expect(view.typed()).toEqual(['a', 'bc'])
})

test('a long paste is split to what one call may carry', async () => {
  const view = attach()
  view.emit(attached(), snapshot(1, ''), { type: 'driving', drive: 1 })
  const text = 'x'.repeat(150_000)
  view.type(text)
  await settle()
  expect(view.typed().map((part) => part.length)).toEqual([66_000, 66_000, 18_000])
  expect(view.typed().join('')).toBe(text)
})

test('lost keys are said and never sent again', async () => {
  const view = attach(({ op }) => {
    if (op === 'terminals.input') throw new RoamError('unavailable')
  })
  view.emit(attached(), snapshot(1, ''), { type: 'driving', drive: 1 })
  view.type('rm -r x\r')
  await settle()
  expect(view.typed()).toEqual(['rm -r x\r'])
  expect(view.seen).toContain('input lost')
})

test('someone who may only watch sends nothing', async () => {
  const view = attach()
  view.emit(attached('watch'), snapshot(1, 'x'))
  view.type('a')
  view.socket.send({ type: 'resize', sequence: '0', generation: 1, cols: 10, rows: 10 })
  await settle()
  expect(view.calls).toEqual([])
  expect(view.seen).toEqual(['watch', { cols: 80, rows: 24 }])
})

test('acknowledges the total drawn on the link, its snapshot included', async () => {
  const view = attach()
  view.emit(attached(), snapshot(1, 'four'), { type: 'output', link: 1, data: base64('six') })
  view.socket.send({ type: 'ack', throughSequence: '8', availableCreditBytes: 7 })
  await settle()
  expect(view.calls).toEqual([
    { op: 'terminals.ack', input: { attachment: 'a1', link: 1, total: 7 } },
  ])
  // A new link starts its count again, and an old frame's ack is not counted on it.
  view.emit(snapshot(2, 'ab'))
  view.socket.send({ type: 'ack', throughSequence: '9', availableCreditBytes: 2 })
  await settle()
  expect(view.calls[1]!.input).toEqual({ attachment: 'a1', link: 2, total: 2 })
})

test('takes the size it is told to set, and fits before typing over another view', async () => {
  const view = attach()
  view.emit(attached(), snapshot(1, ''))
  expect(view.calls).toEqual([])
  view.type('a')
  await settle()
  expect(view.calls.map(({ op }) => op)).toEqual(['terminals.resize', 'terminals.input'])
  expect(view.calls[0]!.input).toEqual({ session: 's', terminal: 't', cols: 100, rows: 30 })
  view.emit({ type: 'size', cols: 100, rows: 30 }, { type: 'driving', drive: 4 })
  view.socket.send({ type: 'resize', sequence: '0', generation: 1, cols: 90, rows: 20 })
  await settle()
  expect(view.calls.at(-1)).toEqual({
    op: 'terminals.resize',
    input: { session: 's', terminal: 't', cols: 90, rows: 20, drive: 4 },
  })
  expect(view.seen.at(-1)).toBe('own size')
})

test('a lost connection opens again; an ended or refused terminal does not', () => {
  const lost = attach()
  lost.emit(attached(), snapshot(1, ''), { type: 'reconnecting' })
  expect([lost.closes(), lost.stopped()]).toEqual([1, 1])

  const dropped = attach()
  dropped.end(new RoamError('unavailable'))
  expect(dropped.closes()).toBe(1)

  const ended = attach()
  ended.emit(attached(), snapshot(1, ''), { type: 'ended', exitCode: 7 })
  expect(ended.frames.at(-1)).toEqual({ type: 'close', code: 'normal' })
  expect(ended.seen).toContainEqual({ ended: 7 })
  expect(ended.closes()).toBe(0)

  const changed = attach()
  changed.end(new RoamError('unsupported'))
  expect(changed.seen).toEqual(['unsupported'])
  expect(changed.frames.at(-1)).toMatchObject({ type: 'error', error: { retryable: false } })
  expect(changed.closes()).toBe(0)
})

test('what a lost connection drew is never acknowledged on the next one', async () => {
  let refuse = true
  const view = attach(({ op }) => {
    if (op === 'terminals.ack' && refuse) throw new RoamError('unavailable')
  })
  view.emit(attached(), snapshot(1, 'a long screen'))
  view.socket.send({ type: 'ack', throughSequence: '7', availableCreditBytes: 13 })
  await settle()
  // The connection starts the watch again by itself, and the new attachment counts from 1 too.
  view.emit({ type: 'output', link: 1, data: base64('more') })
  view.emit({ ...attached(), attachment: 'a2' } as RoamTerminalEvent, snapshot(1, 'hi'))
  refuse = false
  view.socket.send({ type: 'ack', throughSequence: '8', availableCreditBytes: 4 })
  await new Promise((resolve) => setTimeout(resolve, 600))
  view.socket.send({ type: 'ack', throughSequence: '9', availableCreditBytes: 2 })
  await settle()
  expect(view.calls.map(({ input }) => input)).toEqual([
    { attachment: 'a1', link: 1, total: 13 },
    { attachment: 'a2', link: 1, total: 2 },
  ])
})

test('keys still waiting when the connection drops or the view closes are said to be lost', async () => {
  for (const leave of ['reconnecting', 'close'] as const) {
    let release: (() => void) | undefined
    const view = attach(({ op }) =>
      op === 'terminals.input' ? new Promise<void>((resolve) => (release = resolve)) : undefined
    )
    view.emit(attached(), snapshot(1, ''), { type: 'driving', drive: 1 })
    await settle()
    view.type('a')
    view.type('b')
    await settle()
    if (leave === 'close') view.socket.close(1000, 'closed')
    else view.emit({ type: 'reconnecting' })
    release?.()
    await settle()
    expect(view.typed()).toEqual(['a'])
    expect(view.seen.filter((each) => each === 'input lost')).toEqual(['input lost'])
  }
})

test('a size changed and changed back leaves the terminal at the size of the view', async () => {
  const view = attach()
  view.emit(attached(), snapshot(1, ''), { type: 'driving', drive: 1 })
  view.emit({ type: 'size', cols: 100, rows: 30 })
  await settle()
  const resize = (cols: number) =>
    view.socket.send({ type: 'resize', sequence: '0', generation: 1, cols, rows: 30 })
  resize(60)
  await settle()
  // Roam's word of the new size comes after the view is back at its first one.
  resize(100)
  await settle()
  view.emit({ type: 'size', cols: 60, rows: 30 })
  await settle()
  expect(view.calls.at(-1)).toMatchObject({ op: 'terminals.resize', input: { cols: 100 } })
})
