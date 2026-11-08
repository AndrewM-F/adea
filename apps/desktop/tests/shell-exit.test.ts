import { expect, test } from 'bun:test'
import { appLauncherPath, installShellExit } from '../shell/src/shell-exit'

// A quit by signal stops the shell's own processes in the signal handler itself (it must not rely
// on Bun's 'exit' listeners), then the app's launcher when that is the parent, then exits.

const execPath = '/Applications/Adea.app/Contents/MacOS/bun'

function wired(parentCommand: string | undefined) {
  const listeners = new Map<string, () => void>()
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

test('a signal stops the owned processes, then the app launcher, then exits', () => {
  const { listeners, events } = wired(appLauncherPath(execPath))
  expect([...listeners.keys()].toSorted()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM', 'exit'])
  listeners.get('SIGTERM')!()
  expect(events).toEqual(['stop', 'kill 4242 SIGTERM', 'exit 0'])
  // The 'exit' listener that follows stops nothing twice.
  listeners.get('exit')!()
  expect(events).toEqual(['stop', 'kill 4242 SIGTERM', 'exit 0'])
})

test('a parent that is not this bundle launcher is never signalled', () => {
  for (const parent of ['/bin/zsh', '/Applications/Other.app/Contents/MacOS/launcher', undefined]) {
    const { listeners, events } = wired(parent)
    listeners.get('SIGINT')!()
    expect(events).toEqual(['stop', 'exit 0'])
  }
})

test('any other way out still stops the owned processes', () => {
  const { listeners, events } = wired(undefined)
  listeners.get('exit')!()
  expect(events).toEqual(['stop'])
})
