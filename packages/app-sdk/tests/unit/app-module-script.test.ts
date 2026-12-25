import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://127.0.0.1:4700/' })

import { defineApp, fullWidth } from '../../src/define'
import {
  exposeSharedModules,
  loadAppModule,
  SHARED_MODULES_GLOBAL,
  type SharedModules,
} from '../../src/shared-modules'

const notes = defineApp({
  id: 'dev.example.notes',
  name: 'Notes',
  description: 'Quick notes.',
  icon: () => null,
  surface: 'dev',
  layout: fullWidth,
  main: async () => () => null,
})
const expected = { id: notes.id, sdk: 1 }

/** As a browser runs module scripts: each URL once, whatever number of scripts name it. */
let runs: string[] = []
let append: ReturnType<typeof spyOn>
let run: (url: string) => void = () => {}
beforeEach(() => {
  runs = []
  exposeSharedModules({} as SharedModules)
  append = spyOn(document.head, 'append').mockImplementation((...nodes: unknown[]) => {
    const { src } = nodes[0] as HTMLScriptElement
    queueMicrotask(() => {
      if (runs.includes(src)) return
      runs.push(src)
      run(src)
    })
  })
})
afterEach(() => append.mockRestore())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const announce = (url: string) =>
  (globalThis as unknown as Record<string, { announce(url: string, app: unknown): void }>)[
    SHARED_MODULES_GLOBAL
  ]!.announce(url, notes)

test('an app loads again under the same URL, which a window runs only once', async () => {
  run = announce
  const url = '/__apps/dev.example.notes/1.0.0/app/main.js'
  expect((await loadAppModule(url, expected)).id).toBe(notes.id)
  expect((await loadAppModule(url, expected)).id).toBe(notes.id)
  expect(runs).toHaveLength(1)
})

test('two loads of one app at the same time both get it', async () => {
  run = announce
  const url = '/__apps/dev.example.notes/1.0.2/app/main.js'
  const both = await Promise.all([loadAppModule(url, expected), loadAppModule(url, expected)])
  expect(both.map((app) => app.id)).toEqual([notes.id, notes.id])
})

test('a module that throws while it runs is refused at once, with its error', async () => {
  run = (url) => {
    // Another script's error is not this app's.
    window.dispatchEvent(
      new ErrorEvent('error', { message: 'other', filename: 'http://127.0.0.1:4700/assets/x.js' })
    )
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', filename: url }))
  }
  await expect(
    loadAppModule('/__apps/dev.example.notes/1.0.1/app/main.js', expected)
  ).rejects.toThrow('boom')
})
