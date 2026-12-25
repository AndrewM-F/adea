import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeIdleWakeups, withoutIdleWakeups } from '../shell/scripts/electrobun-idle-wakeups'
import { HOST_MESSAGE_POLL_MS } from '../shell/src/window-event-rate'

// The three places Electrobun 2.0.5 polls or registers, as its packaged main process has them,
// in a runnable harness around a fake core.
const STOCK = `return (core_, native_, process, Bun, setInterval, setTimeout, native) => {
  const calls = [];
  const drainQueuedHostMessages = () => { calls.push("drain"); };
  const startHostMessagePolling = (error) => {
  calls.push(error ? "poll:" + error.message : "poll");
  setInterval(drainQueuedHostMessages, 16);
  drainQueuedHostMessages();
  };
  const wakeupReadFd = core_.symbols.getHostMessageWakeupReadFD();
  const isRealBunRuntime = true;
  if (true) {
    if (isRealBunRuntime) {
      startHostMessagePolling();
    } else if (typeof wakeupReadFd === "number") {
      calls.push("socket");
    }
  }
  const globalShortcutHandlers = new Map;
  const globalShortcutCallback = "callback";
  const toCString = (text) => text;
  if (native) {
    native_.symbols.setGlobalShortcutCallback(globalShortcutCallback);
  }
  const GlobalShortcut = {
    register: (accelerator, callback) => {
      if (!native || globalShortcutHandlers.has(accelerator))
        return false;
      const result = native_.symbols.registerGlobalShortcut(toCString(accelerator));
      if (result)
        globalShortcutHandlers.set(accelerator, callback);
      return result;
    }
  };
  return { calls, GlobalShortcut };
}`

function run(source: string, platform: string, stream: () => AsyncIterable<unknown>, fd = 7) {
  const native: string[] = []
  const intervals: number[] = []
  const polls: { poll: () => void; ms: number }[] = []
  const app = new Function(source)()(
    {
      symbols: {
        getHostMessageWakeupReadFD: () => fd,
        duplicateHostMessageWakeupReadFD: () => fd + 1,
      },
    },
    {
      symbols: {
        setGlobalShortcutCallback: () => native.push('listen'),
        registerGlobalShortcut: (accelerator: string) => native.push(accelerator) > 0,
      },
    },
    { platform },
    { file: () => ({ stream }) },
    (_callback: () => void, ms: number) => intervals.push(ms),
    (poll: () => void, ms: number) => polls.push({ poll, ms }),
    true
  ) as {
    calls: string[]
    GlobalShortcut: { register(accelerator: string, callback: () => void): boolean }
  }
  return { ...app, native, intervals, polls }
}

const never = async function* () {
  yield 1
  yield 2
  await new Promise(() => undefined)
}

test('page messages are read when the core signals them, not on a 16 ms timer', async () => {
  const app = run(withoutIdleWakeups(STOCK), 'linux', never)
  await Bun.sleep(5)
  expect(app.calls).toEqual(['drain', 'drain'])
  expect(app.intervals).toEqual([1000])
})

test('an ended or failed signal stream goes back to polling', async () => {
  const ended = run(withoutIdleWakeups(STOCK), 'darwin', async function* () {})
  const failed = run(withoutIdleWakeups(STOCK), 'darwin', async function* () {
    yield 1
    throw new Error('closed')
  })
  await Bun.sleep(5)
  expect(ended.calls).toEqual(['poll', 'drain'])
  expect(failed.calls).toEqual(['drain', 'poll:closed', 'drain'])
})

test('Windows, and a core without a signal pipe, keep polling', () => {
  expect(run(withoutIdleWakeups(STOCK), 'win32', never).calls).toEqual(['poll', 'drain'])
  expect(run(withoutIdleWakeups(STOCK), 'linux', never, -1).calls).toEqual(['poll', 'drain'])
})

test('polling follows the interval the shell sets, and never goes below 16 ms', () => {
  const app = run(withoutIdleWakeups(STOCK), 'win32', never)
  try {
    for (const ms of [50, 10]) {
      Object.assign(globalThis, { [HOST_MESSAGE_POLL_MS]: ms })
      app.polls.at(-1)?.poll()
    }
    expect(app.polls.map(({ ms }) => ms)).toEqual([16, 50, 16])
    expect(app.calls).toEqual(['poll', 'drain', 'drain', 'drain'])
  } finally {
    Reflect.deleteProperty(globalThis, HOST_MESSAGE_POLL_MS)
  }
})

test('Linux listens for global shortcuts from the first registration; elsewhere from the start', () => {
  const linux = run(withoutIdleWakeups(STOCK), 'linux', never)
  expect(linux.native).toEqual([])
  expect(linux.GlobalShortcut.register('Escape', () => undefined)).toBe(true)
  linux.GlobalShortcut.register('Control+K', () => undefined)
  expect(linux.native).toEqual(['listen', 'Escape', 'Control+K'])
  expect(run(withoutIdleWakeups(STOCK), 'darwin', never).native).toEqual(['listen'])
})

test('an Electrobun whose polling moved fails the build, and a second pass changes nothing', () => {
  const patched = withoutIdleWakeups(STOCK)
  expect(withoutIdleWakeups(patched)).toBe(patched)
  expect(() => withoutIdleWakeups(STOCK.replace('startHostMessagePolling();', ''))).toThrow(
    "Electrobun's idle polling changed"
  )
  expect(() => withoutIdleWakeups(STOCK + STOCK)).toThrow("Electrobun's idle polling changed")
})

test('the build edits the main process on every layout and refuses a build without one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-idle-wakeups-'))
  try {
    await expect(removeIdleWakeups(root)).rejects.toThrow('No packaged main process')
    for (const app of ['Adea/Resources/app/bun', 'Adea.app/Contents/Resources/app/bun']) {
      mkdirSync(join(root, app), { recursive: true })
      writeFileSync(join(root, app, 'index.js'), STOCK)
    }
    expect(await removeIdleWakeups(root)).toHaveLength(2)
    expect(readFileSync(join(root, 'Adea/Resources/app/bun/index.js'), 'utf8')).toBe(
      withoutIdleWakeups(STOCK)
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
