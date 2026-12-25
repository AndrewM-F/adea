import { expect, test } from 'bun:test'
import { Cause, Effect } from 'effect'

import { effectFailure, runEffectPromise, settledStep } from '../src/server/effect/promise-boundary'

test('a Promise caller gets the value, or the original failure without an Effect wrapper', async () => {
  const refused = new Error('refused')
  const thrown = new Error('thrown')
  expect(await runEffectPromise(settledStep(async () => 'value'))).toBe('value')
  await expect(runEffectPromise(Effect.fail(refused))).rejects.toBe(refused)
  await expect(runEffectPromise(settledStep(() => Promise.reject(thrown)))).rejects.toBe(thrown)
  expect(effectFailure(Cause.fail('expected'))).toBe('expected')
  expect(effectFailure(Cause.interrupt())).toBeInstanceOf(Error)
})

test('a request that is already cancelled starts nothing', async () => {
  let started = false
  const program = Effect.sync(() => {
    started = true
  })
  const reason = new Error('the page was closed')
  await expect(runEffectPromise(program, AbortSignal.abort(reason))).rejects.toBe(reason)
  expect(started).toBeFalse()
  await runEffectPromise(program, new AbortController().signal)
  expect(started).toBeTrue()
})
