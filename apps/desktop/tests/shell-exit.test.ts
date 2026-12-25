import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  appLauncherPath,
  installShellExit,
  killAfterQuit,
  stopDesktopOwnedProcesses,
} from '../shell/src/shell-exit'

// A quit by signal stops the shell's own processes in the signal handler itself (it must not rely
// on Bun's 'exit' listeners), then the app's launcher when that is the parent, then exits.

const execPath = '/Applications/Adea.app/Contents/MacOS/bun'

function wired(parentCommand: string | undefined) {
  const listeners = new Map<string, () => void | Promise<void>>()
  const events: string[] = []
  installShellExit({
    stopOwned: () => events.push('stop'),
    execPath,
    parentPid: () => 4242,
    commandOf: (pid) => (pid === 4242 ? parentCommand : undefined),
    kill: (pid, signal) => events.push(`kill ${pid} ${signal}`),
    exit: (code) => events.push(`exit ${code}`),
    on: (signal, listener) => listeners.set(signal, listener),
  })
  return { listeners, events }
}

test('a signal drains owned processes, then the app launcher, then exits', async () => {
  const { listeners, events } = wired(appLauncherPath(execPath))
  expect([...listeners.keys()].toSorted()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM', 'exit'])
  await listeners.get('SIGTERM')!()
  expect(events).toEqual(['stop', 'kill 4242 SIGTERM', 'exit 0'])
  // The 'exit' listener that follows stops nothing twice.
  listeners.get('exit')!()
  expect(events).toEqual(['stop', 'kill 4242 SIGTERM', 'exit 0'])
})

test('a parent that is not this bundle launcher is never signalled', async () => {
  for (const parent of ['/bin/zsh', '/Applications/Other.app/Contents/MacOS/launcher', undefined]) {
    const { listeners, events } = wired(parent)
    await listeners.get('SIGINT')!()
    expect(events).toEqual(['stop', 'exit 0'])
  }
})

test('any other way out still starts stopping the owned processes', async () => {
  const { listeners, events } = wired(undefined)
  await listeners.get('exit')!()
  expect(events).toEqual(['stop'])
})

test('a quit from the menu or the last window stops the owned processes before the native exit', async () => {
  // Electrobun ends such a quit with `_exit` right after it asked `before-quit`: no 'exit' listener
  // and nothing asynchronous runs any more.
  const child = Bun.spawnSync([
    process.execPath,
    '-e',
    `import { dlopen } from 'bun:ffi'
     process.on('exit', () => console.log('exit listener'))
     dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', {
       _exit: { args: ['i32'], returns: 'void' },
     }).symbols._exit(0)`,
  ])
  if (process.platform !== 'win32') expect(child.stdout.toString()).toBe('')

  const events: string[] = []
  const app = new EventEmitter()
  installShellExit({
    stopOwned: () => events.push('stop'),
    execPath,
    parentPid: () => 1,
    commandOf: () => undefined,
    on: () => undefined,
    app,
  })
  app.emit('before-quit', {})
  expect(events).toEqual(['stop'])
  app.emit('before-quit', {})
  expect(events).toEqual(['stop'])

  const entry = readFileSync(join(import.meta.dir, '../shell/src/bun/index.ts'), 'utf8')
  expect(entry).toContain('.default.events,')
  // Another handler here would stop things without knowing the answer.
  expect(entry).not.toContain("on('before-quit'")
})

test('a refused quit stops nothing, whichever handler refuses it', async () => {
  // Electrobun reads the answer once every handler has run, and ADEA then goes on working.
  const refuse = (event: { response?: { allow: boolean } }) => {
    event.response = { allow: false }
  }
  const events: string[] = []
  const app = new EventEmitter()
  app.on('before-quit', refuse)
  installShellExit({
    stopOwned: () => events.push('stop'),
    stopNow: () => events.push('stop now'),
    execPath,
    parentPid: () => 1,
    commandOf: () => undefined,
    on: () => undefined,
    app,
  })
  app.emit('before-quit', {})
  expect(events).toEqual([])

  // The same from a handler added later.
  app.off('before-quit', refuse)
  app.on('before-quit', refuse)
  await Promise.resolve()
  app.emit('before-quit', {})
  expect(events).toEqual([])

  app.off('before-quit', refuse)
  app.emit('before-quit', {})
  expect(events).toEqual(['stop', 'stop now'])
})

test('a signal waits for the drain and coalesces repeated signal deliveries', async () => {
  const listeners = new Map<string, () => void | Promise<void>>()
  const events: string[] = []
  let finish!: () => void
  installShellExit({
    stopOwned: () => new Promise<void>((resolve) => (finish = resolve)),
    execPath,
    parentPid: () => 1,
    commandOf: () => undefined,
    exit: (code) => events.push(`exit ${code}`),
    drainTimeoutMs: 1_000,
    on: (signal, listener) => listeners.set(signal, listener),
  })
  const first = listeners.get('SIGTERM')!()
  const second = listeners.get('SIGINT')!()
  expect(events).toEqual([])
  finish()
  await Promise.all([first, second])
  expect(events).toEqual(['exit 0'])
})

test('a signal exits after the bounded drain deadline', async () => {
  const listeners = new Map<string, () => void | Promise<void>>()
  const events: string[] = []
  installShellExit({
    stopOwned: () => new Promise<void>(() => undefined),
    execPath,
    parentPid: () => 1,
    commandOf: () => undefined,
    exit: (code) => events.push(`exit ${code}`),
    drainTimeoutMs: 1,
    on: (signal, listener) => listeners.set(signal, listener),
  })
  await listeners.get('SIGTERM')!()
  expect(events).toEqual(['exit 0'])
})

test('Pi host drain is still awaited when Cortana termination throws', async () => {
  let finish!: () => void
  let piStopCalled = false
  let settled = false
  const stopping = stopDesktopOwnedProcesses(
    () => {
      throw new Error('Cortana termination failed')
    },
    () => {
      piStopCalled = true
      return new Promise<void>((resolve) => (finish = resolve))
    }
  ).then(() => {
    settled = true
  })

  expect(piStopCalled).toBe(true)
  await Promise.resolve()
  expect(settled).toBe(false)
  finish()
  await stopping
  expect(settled).toBe(true)
})

test.skipIf(process.platform === 'win32')(
  'after a native quit, what ignores the signal is ended and what stops is left to stop',
  async () => {
    const run = (script: string) =>
      Bun.spawn(['/bin/sh', '-c', `${script}; echo up; while :; do sleep 0.1; done`], {
        stdout: 'pipe',
      })
    const deaf = run("trap '' TERM")
    const polite = run("trap 'exit 7' TERM")
    const other = run(':')
    for (const child of [deaf, polite, other]) await child.stdout.getReader().read()
    for (const child of [deaf, polite]) child.kill('SIGTERM')
    killAfterQuit([deaf.pid, polite.pid, undefined], 1)
    expect(await polite.exited).toBe(7)
    await deaf.exited
    expect(deaf.signalCode).toBe('SIGKILL')
    // Only what it was given: the terminals' own host has to outlive the app.
    expect(other.exitCode).toBeNull()
    other.kill('SIGKILL')
  }
)
