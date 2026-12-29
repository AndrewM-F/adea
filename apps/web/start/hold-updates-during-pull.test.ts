import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ViteDevServer } from 'vite'
import { holdUpdatesDuringPull, isWindowHeld } from './hold-updates-during-pull.ts'

let directory: string
let lock: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'adea-pull-lock-'))
  lock = join(directory, 'dev-pull.lock')
})
afterEach(() => rm(directory, { recursive: true, force: true }))

/** The part of Vite's dev server the plugin wraps, recording what reaches the window. */
function wrappedServer() {
  const sent: unknown[] = []
  const hot = { send: (payload: unknown) => sent.push(payload) }
  const configure = holdUpdatesDuringPull(lock).configureServer
  if (typeof configure !== 'function') throw new Error('expected a configureServer hook')
  void (configure as (server: ViteDevServer) => unknown)({
    config: { root: directory },
    environments: { client: { hot } },
  } as unknown as ViteDevServer)
  return { hot, sent }
}

test('a compile error reaches the window only while no update is running', async () => {
  const { hot, sent } = wrappedServer()
  const error = { type: 'error', err: { message: 'does not compile', stack: 'at x' } }
  await writeFile(lock, `${process.pid}\nwindow\n`)
  hot.send(error)
  hot.send({ type: 'update', updates: [] })
  hot.send({ type: 'full-reload' })
  expect(sent).toEqual([])

  await rm(lock)
  hot.send(error)
  expect(sent).toEqual([error])
})

test('custom events pass during an update', async () => {
  const { hot, sent } = wrappedServer()
  await writeFile(lock, `${process.pid}\nwindow\n`)
  hot.send('adea:event')
  hot.send({ type: 'custom', event: 'adea:event' })
  expect(sent).toHaveLength(2)
})

test('a lock without a reload to follow, or left by a dead process, holds nothing', async () => {
  expect(isWindowHeld(lock)).toBe(false)
  await writeFile(lock, `${process.pid}\n`)
  expect(isWindowHeld(lock)).toBe(false)
  await writeFile(lock, 'not a pid\nwindow\n')
  expect(isWindowHeld(lock)).toBe(false)
  const ended = Bun.spawn(['true'])
  await ended.exited
  await writeFile(lock, `${ended.pid}\nwindow\n`)
  expect(isWindowHeld(lock)).toBe(false)
})

test('packages installed under the running server hold the window until it restarts', async () => {
  const modules = join(directory, 'node_modules')
  await mkdir(modules)
  await symlink(join(directory, 'ui@0.183.53'), join(modules, 'ui'), 'junction')
  const before = wrappedServer()
  await rm(join(modules, 'ui'))
  await symlink(join(directory, 'ui@0.183.54'), join(modules, 'ui'), 'junction')
  before.hot.send({ type: 'error', err: { message: 'old plugin, new file', stack: 'at x' } })
  expect(before.sent).toEqual([])

  const restarted = wrappedServer()
  restarted.hot.send({ type: 'full-reload' })
  expect(restarted.sent).toHaveLength(1)
})
