import { beforeEach, describe, expect, test } from 'bun:test'

import {
  addWidget,
  DEFAULT_REMOTE_HOME_LAYOUT,
  hiddenWidgets,
  moveWidgetTo,
  parseRemoteHomeLayout,
  readRemoteHomeLayout,
  REMOTE_WIDGETS,
  removeWidget,
  resizeWidget,
  stepWidget,
  writeRemoteHomeLayout,
  type RemoteHomeLayout,
} from '../src/lib/remote-home-layout'

const stored = new Map<string, string>()
let blocked = false
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => {
      if (blocked) throw new Error('blocked')
      return stored.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error('blocked')
      stored.set(key, value)
    },
  },
})

const ids = (layout: RemoteHomeLayout) => layout.map(({ id }) => id)

beforeEach(() => {
  stored.clear()
  blocked = false
})

describe('arranging Home', () => {
  test('a widget leaves, and comes back at the end at its first size', () => {
    const without = removeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'tasks')
    expect(ids(without)).not.toContain('tasks')
    expect(hiddenWidgets(without).map(({ id }) => id)).toEqual(['tasks', 'recent'])
    const again = addWidget(without, 'tasks')
    expect(again.at(-1)).toEqual({ id: 'tasks', size: 'full' })
    expect(addWidget(again, 'tasks')).toBe(again)
  })

  test('a move takes the target’s place in both directions, and the ends hold', () => {
    const layout = DEFAULT_REMOTE_HOME_LAYOUT.slice(0, 3)
    expect(ids(moveWidgetTo(layout, 'briefing', 'needs-you'))).toEqual([
      'tasks',
      'needs-you',
      'briefing',
    ])
    expect(ids(moveWidgetTo(layout, 'needs-you', 'briefing'))).toEqual([
      'needs-you',
      'briefing',
      'tasks',
    ])
    expect(ids(stepWidget(layout, 'tasks', 1))).toEqual(['briefing', 'needs-you', 'tasks'])
    expect(stepWidget(layout, 'briefing', -1)).toBe(layout)
    expect(stepWidget(layout, 'needs-you', 1)).toBe(layout)
    expect(moveWidgetTo(layout, 'tasks', 'recent')).toBe(layout)
  })

  test('only a widget with two sizes changes width', () => {
    const wider = resizeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'machines')
    expect(wider.find(({ id }) => id === 'machines')?.size).toBe('full')
    expect(resizeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'briefing')).toBe(DEFAULT_REMOTE_HOME_LAYOUT)
  })
})

describe('the stored layout', () => {
  test('a phone and a wide window keep their own', () => {
    const phone = removeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'usage')
    const wide = addWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'recent')
    writeRemoteHomeLayout('phone', phone)
    writeRemoteHomeLayout('wide', wide)
    expect(readRemoteHomeLayout('phone')).toEqual(phone)
    expect(readRemoteHomeLayout('wide')).toEqual(wide)
  })

  test('an empty Home stays empty', () => {
    writeRemoteHomeLayout('phone', [])
    expect(readRemoteHomeLayout('phone')).toEqual([])
  })

  test('drops what this version does not know', () => {
    expect(
      parseRemoteHomeLayout([
        { id: 'tasks', size: 'half' },
        { id: 'tasks', size: 'full' },
        { id: 'gone', size: 'full' },
        null,
        { id: 'machines', size: 'full' },
      ])
    ).toEqual([
      { id: 'tasks', size: 'full' },
      { id: 'machines', size: 'full' },
    ])
    expect(parseRemoteHomeLayout('text')).toBeUndefined()
  })

  test('unreadable or blocked storage opens the first layout', () => {
    stored.set('octy:home-layout:v1', '{broken')
    expect(readRemoteHomeLayout('phone')).toBe(DEFAULT_REMOTE_HOME_LAYOUT)
    blocked = true
    expect(() => writeRemoteHomeLayout('phone', [])).not.toThrow()
    expect(readRemoteHomeLayout('phone')).toBe(DEFAULT_REMOTE_HOME_LAYOUT)
  })

  test('holds widget ids and sizes only', () => {
    writeRemoteHomeLayout('phone', DEFAULT_REMOTE_HOME_LAYOUT)
    const written = JSON.parse(stored.get('octy:home-layout:v1')!) as {
      phone: Record<string, string>[]
    }
    expect(written.phone.every((entry) => Object.keys(entry).join() === 'id,size')).toBe(true)
    expect(new Set(REMOTE_WIDGETS.map(({ id }) => id)).size).toBe(REMOTE_WIDGETS.length)
  })
})
