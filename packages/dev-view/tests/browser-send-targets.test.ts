/*
 * Where "Send to chat" goes, and how files reach a chat composer.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { dispatchInsertFiles, listenInsertFiles } from '../src/insert-text'
import {
  chooseSendTarget,
  sentToWords,
  type SendTargetCandidate,
} from '../src/browser/send-target-model'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const chat = (id: string, more: Partial<SendTargetCandidate> = {}): SendTargetCandidate => ({
  id,
  kind: 'chat',
  label: 'Chat',
  takesFiles: true,
  focused: false,
  ...more,
})
const terminal = (id: string, more: Partial<SendTargetCandidate> = {}): SendTargetCandidate => ({
  id,
  kind: 'terminal',
  label: id,
  takesFiles: false,
  focused: false,
  ...more,
})

describe('chooseSendTarget', () => {
  test('a chat on screen wins over any terminal', () => {
    const choice = chooseSendTarget([terminal('t', { focused: true }), chat('c')])
    expect(choice).toEqual({ kind: 'target', target: chat('c') })
  })

  test('of several chats, the focused one, else the one used last, else the person picks', () => {
    const a = chat('a', { lastUsedAt: 5 })
    const b = chat('b', { lastUsedAt: 9 })
    expect(chooseSendTarget([a, chat('f', { focused: true }), b])).toMatchObject({
      target: { id: 'f' },
    })
    expect(chooseSendTarget([a, b])).toMatchObject({ target: { id: 'b' } })
    expect(chooseSendTarget([chat('x'), chat('y')])).toEqual({
      kind: 'pick',
      targets: [chat('x'), chat('y')],
    })
  })

  test('a chat that cannot take files is not a chat target', () => {
    expect(chooseSendTarget([chat('c', { takesFiles: false }), terminal('t')])).toMatchObject({
      target: { id: 't' },
    })
  })

  test('content only a chat takes has no terminal target', () => {
    expect(chooseSendTarget([terminal('t')], { needsFiles: true })).toEqual({ kind: 'none' })
  })

  test('terminals: focused, else used last, else the only one, else the person picks', () => {
    expect(
      chooseSendTarget([terminal('a', { lastUsedAt: 9 }), terminal('b', { focused: true })])
    ).toMatchObject({ target: { id: 'b' } })
    expect(
      chooseSendTarget([terminal('a', { lastUsedAt: 1 }), terminal('b', { lastUsedAt: 2 })])
    ).toMatchObject({ target: { id: 'b' } })
    expect(chooseSendTarget([terminal('a')])).toMatchObject({ target: { id: 'a' } })
    expect(chooseSendTarget([terminal('a'), terminal('b')])).toMatchObject({ kind: 'pick' })
    expect(chooseSendTarget([])).toEqual({ kind: 'none' })
  })

  test('the toast names where it went', () => {
    expect(sentToWords({ kind: 'chat' })).toBe('the chat')
    expect(sentToWords({ kind: 'terminal' })).toBe('the terminal')
  })
})

describe('insert files delivery', () => {
  const file = { name: 'a.png', size: 1, arrayBuffer: async () => new ArrayBuffer(1) }

  test('a receiver takes the files and the sender hears its answer', async () => {
    const receiver = document.createElement('section')
    const received: string[] = []
    const stop = listenInsertFiles(receiver, async (files) => {
      received.push(...files.map((one) => one.name))
      return received.length > 1 ? 'Too many files.' : undefined
    })
    expect(await dispatchInsertFiles(receiver, [file])).toBeUndefined()
    expect(await dispatchInsertFiles(receiver, [file])).toBe('Too many files.')
    stop()
    expect(await dispatchInsertFiles(receiver, [file])).toBe(false)
    expect(received).toEqual(['a.png', 'a.png'])
  })

  test('a receiver that throws refuses in words, and an empty send is not taken', async () => {
    const receiver = document.createElement('section')
    const stop = listenInsertFiles(receiver, async () => {
      throw new Error('boom')
    })
    expect(await dispatchInsertFiles(receiver, [file])).toBe('The files could not be attached.')
    expect(await dispatchInsertFiles(receiver, [])).toBe(false)
    stop()
  })
})
