import { afterEach, expect, test } from 'bun:test'

import { captureWaitUntil, keepAliveUntil, runAfterResponse } from '../src/server/background-task'

afterEach(() => captureWaitUntil(undefined))

const failure = () => Promise.reject(new Error('the work failed'))

test('work after the response keeps the isolate alive until it settles, and never rejects', async () => {
  const kept: Promise<unknown>[] = []
  captureWaitUntil((promise) => kept.push(promise))
  let ran = false
  runAfterResponse(async () => {
    ran = true
    return 'not reported'
  })
  runAfterResponse(failure)
  keepAliveUntil(Promise.resolve('not reported'))
  keepAliveUntil(failure())
  expect(ran).toBeFalse()
  expect(await Promise.all(kept)).toEqual([undefined, undefined, undefined, undefined])
  expect(ran).toBeTrue()
})

test('outside a request the work still runs', async () => {
  const { promise, resolve } = Promise.withResolvers<string>()
  runAfterResponse(async () => resolve('detached'))
  expect(await promise).toBe('detached')

  captureWaitUntil(() => {
    throw new Error('no request context')
  })
  const again = Promise.withResolvers<string>()
  runAfterResponse(async () => again.resolve('still ran'))
  expect(() => keepAliveUntil(Promise.resolve())).not.toThrow()
  expect(await again.promise).toBe('still ran')
})
