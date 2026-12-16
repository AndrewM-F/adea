import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { RuntimeConfig, runtimeConfigLayer } from '../src/server/effect/runtime-config'

test('builds the runtime configuration layer from the supplied process environment', async () => {
  const environment = { ADEA_PIN_TEST: 'from-layer' }
  const config = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* RuntimeConfig
    }).pipe(Effect.provide(runtimeConfigLayer(environment)))
  )
  expect(config.environment).toBe(environment)
})
