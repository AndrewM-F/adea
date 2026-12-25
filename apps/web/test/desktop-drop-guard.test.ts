import { describe, expect, test } from 'bun:test'

import { startDropGuard } from '../src/lib/desktop-drop-guard'

type Place = {
  tagName: string
  type?: string
  isContentEditable?: boolean
  readOnly?: boolean
}

function guard() {
  const listeners = new Map<string, (event: Event) => void>()
  startDropGuard({
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, listener)
    },
  } as unknown as Window)
  return (type: 'dragover' | 'drop', types: string[], place: Place, taken = false) => {
    let prevented = taken
    const dataTransfer = { types, dropEffect: 'copy' }
    listeners.get(type)?.({
      type,
      dataTransfer,
      get defaultPrevented() {
        return prevented
      },
      preventDefault: () => {
        prevented = true
      },
      composedPath: () => [place, { tagName: 'BODY' }],
    } as unknown as Event)
    return { prevented, effect: dataTransfer.dropEffect }
  }
}

const PANE: Place = { tagName: 'DIV' }
const EDITOR: Place = { tagName: 'DIV', isContentEditable: true }

describe('desktop drop guard', () => {
  test('refuses a file or link that nothing on the page takes', () => {
    const send = guard()
    for (const types of [['Files'], ['text/uri-list', 'text/plain']]) {
      expect(send('dragover', types, PANE)).toEqual({ prevented: true, effect: 'none' })
      expect(send('drop', types, PANE).prevented).toBe(true)
    }
    expect(send('drop', ['Files'], EDITOR).prevented).toBe(true)
    expect(send('drop', ['Files'], { tagName: 'TEXTAREA' }).prevented).toBe(true)
    // Fields that take no text take no link either.
    for (const field of [
      { tagName: 'INPUT', type: 'checkbox' },
      { tagName: 'INPUT', type: 'text', readOnly: true },
    ])
      for (const type of ['dragover', 'drop'] as const)
        expect(send(type, ['text/uri-list'], field).prevented).toBe(true)
  })

  test('leaves drops the page takes, file fields and text alone', () => {
    const send = guard()
    expect(send('dragover', ['Files'], PANE, true).effect).toBe('copy')
    expect(send('drop', ['Files'], { tagName: 'INPUT', type: 'file' }).prevented).toBe(false)
    expect(send('dragover', ['Files'], EDITOR).prevented).toBe(false)
    expect(send('drop', ['text/uri-list'], { tagName: 'INPUT', type: 'text' }).prevented).toBe(
      false
    )
    expect(send('drop', ['text/plain'], PANE).prevented).toBe(false)
  })
})
