/*
 * "Add to agent": the `@path` mention, and delivery to the receiver in front of the person.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import {
  agentPathMention,
  dispatchInsertText,
  findInsertTextReceiver,
  listenInsertText,
} from '../src/insert-text'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('agentPathMention', () => {
  test('mentions a path with @ and ends on a space', () => {
    expect(agentPathMention('src/app.ts')).toBe('@src/app.ts ')
  })

  test('quotes a path with whitespace', () => {
    expect(agentPathMention('docs/my notes.md')).toBe('@"docs/my notes.md" ')
    expect(agentPathMention('a "b" c')).toBe('@"a \\"b\\" c" ')
  })
})

describe('insert text delivery', () => {
  test('a receiver takes the text and the sender learns it was taken', () => {
    const receiver = document.createElement('section')
    const received: string[] = []
    const stop = listenInsertText(receiver, (text) => received.push(text))
    expect(dispatchInsertText(receiver, '@a.ts ')).toBe(true)
    expect(received).toEqual(['@a.ts '])
    stop()
    expect(dispatchInsertText(receiver, '@b.ts ')).toBe(false)
    expect(received).toEqual(['@a.ts '])
  })

  test('the preferred container wins over other receivers', () => {
    const root = document.createElement('div')
    const chat = document.createElement('div')
    const composer = document.createElement('section')
    composer.setAttribute('data-insert-text', '')
    chat.append(composer)
    const pane = document.createElement('div')
    const terminal = document.createElement('section')
    terminal.setAttribute('data-insert-text', '')
    pane.append(terminal)
    root.append(pane, chat)
    expect(findInsertTextReceiver(root, [chat, pane])).toBe(composer)
    expect(findInsertTextReceiver(root, [undefined, pane])).toBe(terminal)
    expect(findInsertTextReceiver(root, [terminal])).toBe(terminal)
  })
})
