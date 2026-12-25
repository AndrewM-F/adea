import { expect, test } from 'bun:test'

import { promisesSettled, until } from '../../../dev-view/tests/until'
import { runLoaded } from '../../src/run-loaded'

test('background work whose code could not load starts once it can, and stops once', async () => {
  const seen: string[] = []
  let loads = 0
  const stop = runLoaded(
    async () => {
      loads += 1
      if (loads === 1) throw new TypeError('Failed to fetch dynamically imported module')
      return 'code'
    },
    (module) => {
      seen.push(module)
      return () => seen.push('stopped')
    },
    1
  )
  await until(() => seen.length > 0, 'the work to start')
  expect(seen).toEqual(['code'])
  stop()
  expect(seen).toEqual(['code', 'stopped'])
})

test('work stopped before its code loaded never runs', async () => {
  let ran = false
  const stop = runLoaded(
    async () => 'code',
    () => {
      ran = true
      return () => undefined
    }
  )
  stop()
  await promisesSettled()
  expect(ran).toBe(false)
})
