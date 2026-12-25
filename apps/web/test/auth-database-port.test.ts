import { describe, expect, mock, test } from 'bun:test'
import { Effect, Layer } from 'effect'

mock.module('server-only', () => ({}))
const { AuthDatabase, authDatabaseLayer } = await import('../src/server/effect/auth-database')
const { runtimeConfigLayer } = await import('../src/server/effect/runtime-config')

// The auth edge reads the connection through AuthDatabase, so a runtime can provide another one.
describe('AuthDatabase port', () => {
  test('a provided layer supplies the connection the auth edge reads', async () => {
    const fake = Layer.succeed(AuthDatabase, {
      connectionString: Effect.succeed('postgres://fixture.invalid/disposable'),
    })
    const read = Effect.gen(function* () {
      const auth = yield* AuthDatabase
      return yield* auth.connectionString
    })
    expect(await Effect.runPromise(Effect.provide(read, fake))).toBe(
      'postgres://fixture.invalid/disposable'
    )
  })

  test('the live layer answers undefined for the local fixture (no Worker bindings)', async () => {
    const read = Effect.gen(function* () {
      const auth = yield* AuthDatabase
      return yield* auth.connectionString
    })
    const layer = Layer.provide(authDatabaseLayer, runtimeConfigLayer({}))
    expect(await Effect.runPromise(Effect.provide(read, layer))).toBeUndefined()
  })

  test('the live layer reads the environment of the RuntimeConfig it is given', async () => {
    const read = Effect.gen(function* () {
      const auth = yield* AuthDatabase
      return yield* auth.connectionString
    })
    // A hosted-looking environment with no Worker bindings: the local fixture, never process.env.
    const layer = Layer.provide(authDatabaseLayer, runtimeConfigLayer({ AUTH_DATABASE_URL: 'x' }))
    expect(await Effect.runPromise(Effect.provide(read, layer))).toBeUndefined()
  })
})

// Only the port module may import the connection helper. The principal and entry-access resolvers
// take the connection as a dependency (adea#284 C1), and their Promise edges read it through the port.
describe('auth connection readers', () => {
  test('only the port module imports auth-database.ts', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const src = join(import.meta.dir, '../src')
    const readers: string[] = []
    for (const path of new Bun.Glob('**/*.ts').scanSync(src)) {
      const from = /from '((?:\.\.?\/)+auth-database)'/.exec(readFileSync(join(src, path), 'utf8'))
      // The port has the same file name as the helper: a neighbour imports the port.
      if (from && join(dirname(path), from[1]!) !== 'server/effect/auth-database')
        readers.push(path)
    }
    expect(readers.toSorted()).toEqual(['server/effect/auth-database.ts'])
  })
})
