import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Effect } from 'effect'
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
