// release:inspect: the framework's staged payload check (exactly the configured
// assets, an installer that embeds the staged archive) plus Adea's bundle
// contents gate.
//
// The host module for apps/desktop/scripts/inspect-staged.ts, whose IO runs on Effect.
import { readFile } from 'node:fs/promises'
import { inspectStagedStep, releasePlatform } from '@adea-ai/app-framework/release-steps'
import { Effect } from 'effect'

import { HostOperationFailure, hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'
import {
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  verifyReleasePayload,
} from './verify-release-payload.ts'

function mainEffect(
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    // `--local`: a local release; the framework inspects the staged installer read-only on this
    // (matching) machine instead of requiring a disposable GitHub-hosted runner.
    const local = argv.includes('--local')
    const [argument, directory, ...extra] = argv.filter((value) => value !== '--local')
    const tag = env.RELEASE_TAG
    if (!directory || extra.length || !tag)
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error('Expected [--local], platform, staging directory and RELEASE_TAG')
        )
      )
    const platform = yield* hostSync(() => releasePlatform(argument))
    const config = JSON.parse(yield* hostNative(() => readFile('release-config.json', 'utf8')))
    const { identity, archive } = yield* hostNative(() =>
      inspectStagedStep({ env, config, tag, platform, ...(local ? { local } : {}) }, directory)
    )
    const patchedLinuxActivationHelper = yield* hostNative(() =>
      linuxActivationProvenanceBytes(platform, archive)
    )
    const patchedNativeWrapper = yield* hostNative(() => nativeWrapperProvenanceBytes(platform))
    const contents = yield* hostSync(() =>
      verifyReleasePayload(platform, archive, {
        patchedLinuxActivationHelper,
        patchedNativeWrapper,
      })
    )
    yield* Effect.sync(() => console.log(JSON.stringify({ identity, contents })))
  })
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return runHostMain(mainEffect(argv, env))
}
