// The Files editor's two device preferences and the autosave controller that acts on them.
import { afterEach, describe, expect, test } from 'bun:test'

// A small in-memory `localStorage`, installed before the module under test reads it.
const store = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
})

const { createAutosave } = await import('../src/editor/editor-autosave')
type AutosaveScheduler = import('../src/editor/editor-autosave').AutosaveScheduler
const {
  DEFAULT_EDITOR_PREFERENCES,
  EDITOR_PREFERENCES_KEY,
  editorPreferences,
  parseEditorPreferences,
  setEditorPreferences,
  subscribeEditorPreferences,
} = await import('../src/editor/editor-preferences')

afterEach(() => {
  setEditorPreferences(DEFAULT_EDITOR_PREFERENCES)
})

describe('editor preferences', () => {
  test('default to no wrap, no autosave, line numbers and the active line, and keep nothing in storage', () => {
    expect(editorPreferences()).toEqual({
      wordWrap: false,
      autosave: 'off',
      lineNumbers: true,
      highlightActiveLine: true,
    })
    expect(localStorage.getItem(EDITOR_PREFERENCES_KEY)).toBeNull()
  })

  test('a change is kept on the device, merged with the other choice, and announced', () => {
    let calls = 0
    const stop = subscribeEditorPreferences(() => (calls += 1))
    setEditorPreferences({ wordWrap: true })
    setEditorPreferences({ autosave: 'delay' })
    expect(editorPreferences()).toMatchObject({ wordWrap: true, autosave: 'delay' })
    expect(JSON.parse(localStorage.getItem(EDITOR_PREFERENCES_KEY)!)).toEqual({
      wordWrap: true,
      autosave: 'delay',
    })
    expect(calls).toBe(2)
    stop()
    setEditorPreferences({ wordWrap: false })
    expect(calls).toBe(2)
  })

  test('going back to the defaults clears the stored value', () => {
    setEditorPreferences({ wordWrap: true, autosave: 'blur' })
    setEditorPreferences({ wordWrap: false, autosave: 'off' })
    expect(localStorage.getItem(EDITOR_PREFERENCES_KEY)).toBeNull()
  })

  test('line numbers and the active line are stored only when turned off', () => {
    setEditorPreferences({ lineNumbers: false })
    expect(JSON.parse(localStorage.getItem(EDITOR_PREFERENCES_KEY)!)).toEqual({
      wordWrap: false,
      autosave: 'off',
      lineNumbers: false,
    })
    setEditorPreferences({ highlightActiveLine: false, lineNumbers: true })
    expect(JSON.parse(localStorage.getItem(EDITOR_PREFERENCES_KEY)!)).toEqual({
      wordWrap: false,
      autosave: 'off',
      highlightActiveLine: false,
    })
    expect(parseEditorPreferences(localStorage.getItem(EDITOR_PREFERENCES_KEY))).toMatchObject({
      lineNumbers: true,
      highlightActiveLine: false,
    })
    setEditorPreferences({ highlightActiveLine: true })
    expect(localStorage.getItem(EDITOR_PREFERENCES_KEY)).toBeNull()
  })

  test('a stored value keeps what is valid and defaults the rest', () => {
    expect(parseEditorPreferences('{"wordWrap":true,"autosave":"blur"}')).toEqual({
      wordWrap: true,
      autosave: 'blur',
      lineNumbers: true,
      highlightActiveLine: true,
    })
    expect(parseEditorPreferences('{"wordWrap":"yes","autosave":"always"}')).toEqual(
      DEFAULT_EDITOR_PREFERENCES
    )
    expect(parseEditorPreferences('not json')).toEqual(DEFAULT_EDITOR_PREFERENCES)
    expect(parseEditorPreferences(null)).toEqual(DEFAULT_EDITOR_PREFERENCES)
  })
})

/** A scheduler the test advances by hand. */
function manualScheduler() {
  let next = 1
  const timers = new Map<number, { at: number; run: () => void }>()
  let now = 0
  const scheduler: AutosaveScheduler = {
    set: (run, ms) => {
      timers.set(next, { at: now + ms, run })
      return next++
    },
    clear: (handle) => void timers.delete(handle as number),
  }
  return {
    scheduler,
    pending: () => timers.size,
    advance(ms: number) {
      now += ms
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.run()
        }
      }
    },
  }
}

const make = (mode: 'off' | 'delay' | 'blur', canSave = () => true) => {
  const clock = manualScheduler()
  const saves: number[] = []
  const controller = createAutosave({
    mode,
    delayMs: 1000,
    canSave,
    save: () => void saves.push(saves.length),
    scheduler: clock.scheduler,
  })
  return { clock, saves, controller }
}

describe('autosave', () => {
  test('off never saves', () => {
    const { clock, saves, controller } = make('off')
    controller.edited()
    controller.blurred()
    clock.advance(5000)
    expect(saves).toHaveLength(0)
  })

  test('delay saves once, a pause after the last edit', () => {
    const { clock, saves, controller } = make('delay')
    controller.edited()
    clock.advance(600)
    controller.edited()
    clock.advance(600)
    expect(saves).toHaveLength(0)
    clock.advance(400)
    expect(saves).toHaveLength(1)
  })

  test('delay also saves when focus leaves before the pause is up', () => {
    const { clock, saves, controller } = make('delay')
    controller.edited()
    controller.blurred()
    expect(saves).toHaveLength(1)
    clock.advance(2000)
    expect(saves).toHaveLength(1)
  })

  test('blur saves when focus leaves, and not on a timer', () => {
    const { clock, saves, controller } = make('blur')
    controller.edited()
    clock.advance(5000)
    expect(saves).toHaveLength(0)
    controller.blurred()
    expect(saves).toHaveLength(1)
  })

  test('nothing is saved when the file cannot be (clean, conflicted, read-only)', () => {
    const { clock, saves, controller } = make('delay', () => false)
    controller.edited()
    clock.advance(2000)
    controller.blurred()
    expect(saves).toHaveLength(0)
  })

  test('switching away from delay drops a pending save; closing does too', () => {
    const first = make('delay')
    first.controller.edited()
    first.controller.setMode('off')
    first.clock.advance(2000)
    expect(first.saves).toHaveLength(0)

    const second = make('delay')
    second.controller.edited()
    second.controller.dispose()
    expect(second.clock.pending()).toBe(0)
    second.clock.advance(2000)
    expect(second.saves).toHaveLength(0)
  })

  test('a save that is still running is not started twice', async () => {
    const clock = manualScheduler()
    let release: (() => void) | undefined
    let started = 0
    const controller = createAutosave({
      mode: 'blur',
      delayMs: 1000,
      canSave: () => true,
      save: () => {
        started += 1
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
      scheduler: clock.scheduler,
    })
    controller.blurred()
    controller.blurred()
    expect(started).toBe(1)
    release?.()
    await Promise.resolve()
    await Promise.resolve()
    controller.blurred()
    expect(started).toBe(2)
  })

  test('an edit made while a slow save runs is saved after it', async () => {
    const clock = manualScheduler()
    const releases: Array<() => void> = []
    const controller = createAutosave({
      mode: 'delay',
      delayMs: 1000,
      canSave: () => true,
      save: () => new Promise<void>((resolve) => void releases.push(resolve)),
      scheduler: clock.scheduler,
    })
    controller.edited()
    clock.advance(1000)
    expect(releases).toHaveLength(1)
    controller.edited()
    clock.advance(1000)
    // The first save is still writing the older text.
    expect(releases).toHaveLength(1)
    releases[0]!()
    await Promise.resolve()
    await Promise.resolve()
    clock.advance(1000)
    expect(releases).toHaveLength(2)
  })
})
