import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

function mainEffect(): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const require = createRequire(join(process.cwd(), 'package.json'))
    const entry = yield* hostSync(() => require.resolve('electrobun/package.json'))
    const manifest = yield* hostSync(
      () => JSON.parse(readFileSync(entry, 'utf8')) as { version?: unknown }
    )
    if (manifest.version !== '2.0.5')
      return yield* Effect.fail(new Error('Release requires pinned Electrobun 2.0.5'))
    const resolver = yield* hostSync(() =>
      readFileSync(join(dirname(entry), 'bin/resolve-hutch.cjs'), 'utf8')
    )
    if (!/const PAIRED_HUTCH_VERSION = ["']0\.28\.2["']/.test(resolver))
      return yield* Effect.fail(new Error('Release requires paired official Hutch 0.28.2'))
    if (
      process.env.HUTCH_BIN ||
      process.env.HUTCH_CLI_BIN ||
      process.env.HUTCH_VERSION ||
      process.env.HUTCH_DEFAULT_CLI
    )
      return yield* Effect.fail(new Error('Release rejects external Hutch overrides'))
    console.log(
      'Pinned Electrobun 2.0.5 / official paired Hutch 0.28.2; resolver enforces the paired executable'
    )
  })
}

runHostSync(mainEffect())
