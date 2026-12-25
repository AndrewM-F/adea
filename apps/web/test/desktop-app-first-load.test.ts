// How installed apps load as a window opens. Its own file: the first load happens once for each window,
// and here one app never answers.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { registeredApps } from '@adea-ai/app-sdk/registry'
import { flush } from 'solid-js'

import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { createDesktopAppPackages } from '../src/lib/desktop-app-packages'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const framed = (id: string) => ({
  id,
  version: '1.0.0',
  name: id.split('.').at(-1)!,
  sdk: 1,
  url: `/__apps/${id}/main.js`,
  base: `/__apps/${id}/`,
  grants: [],
  runtime: 'frame',
  frame: `/__apps/${id}/__frame`,
})
const described = (id: string) => ({
  version: '1.0.0',
  descriptor: {
    id,
    name: id,
    description: 'Fixture.',
    layout: { sidebar: false, utilities: false },
    surface: 'dev',
    main: true,
  },
})
const on = () => registeredApps().map((app) => app.id)

test('an app that never answers holds up no other app, only a window that opens on it', async () => {
  const answers = Promise.withResolvers<unknown>()
  const installed = ['dev.me.silent', 'dev.me.slow', 'dev.me.quick']
  const invoke = async (command: string, args?: { id: string }) => {
    if (command === 'app_packages_loadable') return installed.map(framed)
    if (command !== 'app_packages_storage_get') return undefined
    // What each app is, as far as it says: at once, after a while, never.
    if (args!.id === 'dev.me.quick' || args!.id === 'dev.me.new') return described(args!.id)
    return args!.id === 'dev.me.slow' ? answers.promise : new Promise(() => {})
  }
  Object.assign(window, { __adeaDesktop: { invoke, listen: async () => () => undefined } })
  const service = createDesktopAppPackages({} as DevRuntimeService)
  const registers = async (id: string) => {
    while (!on().includes(id)) await new Promise((resolve) => setImmediate(resolve))
    flush()
  }

  // Before the shell has listed the apps, any of them may be on its way.
  expect(service.startingApp!('dev.me.quick')).toEqual({})
  void service.load()
  await registers('dev.me.quick')
  expect(service.startingApp!('dev.me.quick')).toBeUndefined()
  expect(service.startingApp!('dev.me.slow')).toEqual({ name: 'slow' })
  expect(service.startingApp!('dev.me.silent')).toEqual({ name: 'silent' })
  expect(service.startingApp!('dev.me.gone')).toBeUndefined()

  // An app installed meanwhile waits for itself alone.
  installed.push('dev.me.new')
  expect(await service.load('dev.me.new')).toContain('dev.me.new')

  // One that comes later still takes its place in install order.
  answers.resolve(described('dev.me.slow'))
  await registers('dev.me.slow')
  expect(on()).toEqual(['dev.me.slow', 'dev.me.quick', 'dev.me.new'])
  expect(service.startingApp!('dev.me.silent')).toEqual({ name: 'silent' })
})
