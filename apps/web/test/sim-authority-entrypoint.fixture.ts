import { expect, mock, test } from 'bun:test'
import { requestDatabaseLayer } from '../src/server/effect/database'
import { Effect } from 'effect'

mock.module('cloudflare:workers', () => ({ WorkerEntrypoint: Object }))
mock.module('../src/server/database', () => ({
  applicationDatabase: () => ({}),
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({}))
    ),
}))
mock.module('../src/server/request-scope', () => ({
  withRequestScope: (run: () => unknown) => run(),
}))
mock.module('../src/server/worker-bindings', () => ({
  captureWorkerBindings: () => undefined,
  hydrateSecretStoreBindings: async () => undefined,
}))

test('the app entrypoint exposes the four authority methods over RPC and no fetch handler', async () => {
  const { SimAuthorityEntrypoint } = await import('../src/start/sim-authority-entrypoint')
  const members = Object.getOwnPropertyNames(SimAuthorityEntrypoint.prototype)
    .filter((name) => name !== 'constructor')
    .toSorted()
  expect(members).toEqual(['allowlisted', 'redeemAndSave', 'sessionContext', 'sessionLive'])
  expect('fetch' in SimAuthorityEntrypoint.prototype).toBe(false)
})
