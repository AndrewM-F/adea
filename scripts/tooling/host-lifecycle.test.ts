import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Effect, Fiber } from 'effect'
import { checkedHostCommandEffect, hostCommandEffect } from './host-command.ts'
import { hostNative, runHostEffect, runHostMain } from './host-effect.ts'

test('native exceptions retain identity whether thrown before or after a promise starts', async () => {
  const failure = new Error('native fixture failed')
  await expect(
    runHostEffect(
      hostNative(() => {
        throw failure
      })
    )
  ).rejects.toBe(failure)
  await expect(runHostEffect(hostNative(() => Promise.reject(failure)))).rejects.toBe(failure)
})

for (const [signal, status] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  test(`host CLI reports ${signal} only after release and removes its listeners`, async () => {
    const bus = new EventEmitter()
    const host = {
      exitCode: undefined as number | undefined,
      on: bus.on.bind(bus),
      off: bus.off.bind(bus),
    }
    const timeline: string[] = []
    const run = runHostMain(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              timeline.push('open')
              queueMicrotask(() => bus.emit(signal))
            }),
            () =>
              Effect.sync(() => {
                timeline.push('closed')
              })
          )
          return yield* Effect.never
        })
      ),
      host
    )
    await run
    expect(timeline).toEqual(['open', 'closed'])
    expect(host.exitCode).toBe(status)
    expect(bus.eventNames()).toEqual([])
  })
}

test('captured command rejects oversized output and reports a nonzero child status', async () => {
  const exec = process.execPath
  await expect(
    runHostEffect(
      hostCommandEffect(exec, ['-e', 'console.log("too many bytes")'], {
        capture: true,
        maxBuffer: 4,
        graceMs: 100,
      })
    )
  ).rejects.toThrow('exceeded its captured output limit')
  await expect(
    runHostEffect(
      checkedHostCommandEffect(exec, ['-e', 'console.error("fixture"); process.exitCode = 7'], {
        capture: true,
      })
    )
  ).rejects.toThrow('exited with status 7: fixture')
  expect(
    await runHostEffect(
      checkedHostCommandEffect(exec, ['-e', 'console.log("  value  ")'], {
        capture: true,
      })
    )
  ).toBe('value')
})

test('the command deadline fails and does not wait for unrelated live timers', async () => {
  await expect(
    runHostEffect(
      hostCommandEffect(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        capture: true,
        timeoutMs: 100,
        graceMs: 100,
      })
    )
  ).rejects.toThrow('exceeded its command deadline')
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The real spawn, telling the test which process it made. */
const spawnAndTell = (tell: (pid: number) => void) =>
  ((...call: Parameters<typeof spawn>) => {
    const child = spawn(...call)
    tell(child.pid!)
    return child
  }) as typeof spawn

async function gone(pid: number): Promise<boolean> {
  for (const until = Date.now() + 5_000; Date.now() < until; await Bun.sleep(10))
    if (!alive(pid)) return true
  return false
}

test('a command that ignores the polite stop is ended by force', async () => {
  let pid = 0
  await expect(
    runHostEffect(
      hostCommandEffect(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("up")'],
        {
          capture: true,
          timeoutMs: 1_500,
          graceMs: 100,
          spawnProcess: spawnAndTell((made) => (pid = made)),
        }
      )
    )
  ).rejects.toThrow('exceeded its command deadline')
  expect(await gone(pid)).toBe(true)
})

test('an interrupted command takes its process with it', async () => {
  const started = Promise.withResolvers<number>()
  const running = Effect.runFork(
    hostCommandEffect(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      graceMs: 100,
      spawnProcess: spawnAndTell(started.resolve),
    })
  )
  const pid = await started.promise
  expect(alive(pid)).toBe(true)
  await Effect.runPromise(Fiber.interrupt(running))
  expect(await gone(pid)).toBe(true)
})

test('a command that cannot start fails with the reason instead of a status', async () => {
  await expect(
    runHostEffect(hostCommandEffect('adea-no-such-command', [], { capture: true }))
  ).rejects.toThrow(/ENOENT|not found/)
})

test('on Windows a command still ends when taskkill cannot run', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  let pid = 0
  try {
    // taskkill.exe is not on this machine, which is the failure the fallback is for.
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    await expect(
      runHostEffect(
        hostCommandEffect(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          capture: true,
          timeoutMs: 100,
          spawnProcess: spawnAndTell((made) => (pid = made)),
        })
      )
    ).rejects.toThrow('exceeded its command deadline')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
  expect(await gone(pid)).toBe(true)
})
