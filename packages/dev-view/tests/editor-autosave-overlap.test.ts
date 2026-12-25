// Autosave while a save is still running (a remote machine, a large file): what was typed
// meanwhile is written afterwards, without the person having to touch the file again.
import { expect, test } from 'bun:test'

import { createAutosave } from '../src/editor/editor-autosave'

/** An editor whose saves finish when the test says so, and whose timers the test fires. */
function slowEditor(mode: 'delay' | 'blur') {
  let text = ''
  let disk = ''
  let timer: (() => void) | undefined
  const finish: ((outcome: 'saved' | 'failed') => void)[] = []
  const controller = createAutosave({
    mode,
    delayMs: 1_000,
    canSave: () => text !== disk,
    save: async () => {
      const writing = text
      const done = Promise.withResolvers<'saved' | 'failed'>()
      finish.push(done.resolve)
      if ((await done.promise) === 'saved') disk = writing
    },
    scheduler: {
      set: (run) => (timer = run),
      clear: () => (timer = undefined),
    },
  })
  return {
    controller,
    type(added: string) {
      text += added
      controller.edited()
    },
    pause: () => timer?.(),
    async finish(outcome: 'saved' | 'failed' = 'saved') {
      finish.at(-1)!(outcome)
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
    },
    saves: () => finish.length,
    disk: () => disk,
  }
}

test('an edit whose pause ends during a slow save is saved after it', async () => {
  const editor = slowEditor('delay')
  editor.type('a')
  editor.pause()
  editor.type('b')
  editor.pause()
  expect(editor.saves()).toBe(1)
  await editor.finish()
  expect(editor.saves()).toBe(2)
  await editor.finish()
  expect(editor.disk()).toBe('ab')
  expect(editor.saves()).toBe(2)
})

test('leaving the editor during a slow save still saves what was typed meanwhile', async () => {
  const editor = slowEditor('blur')
  editor.type('a')
  editor.controller.blurred()
  editor.type('b')
  editor.controller.blurred()
  await editor.finish()
  await editor.finish()
  expect(editor.disk()).toBe('ab')
})

test('a save asked for meanwhile is dropped when nothing is left to write, or the editor closed', async () => {
  const unchanged = slowEditor('blur')
  unchanged.type('a')
  unchanged.controller.blurred()
  unchanged.controller.blurred()
  await unchanged.finish()
  expect(unchanged.saves()).toBe(1)

  const closed = slowEditor('blur')
  closed.type('a')
  closed.controller.blurred()
  closed.type('b')
  closed.controller.blurred()
  closed.controller.dispose()
  await closed.finish()
  expect(closed.saves()).toBe(1)
})

test('a save that keeps failing is tried once per request, never in a loop', async () => {
  const editor = slowEditor('blur')
  editor.type('a')
  editor.controller.blurred()
  editor.controller.blurred()
  await editor.finish('failed')
  expect(editor.saves()).toBe(2)
  await editor.finish('failed')
  expect(editor.saves()).toBe(2)
})
