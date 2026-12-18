// Some script tests load workspace source that imports other workspace packages through their
// export maps, which name compiled `dist` entries. The unit lane builds those first
// (`orch:coverage` depends on `orch:build`), so in the lane the import always resolves. A checkout
// that ran `bun test scripts/*.test.ts` without that build cannot load the module at all, and a
// static import would then fail the whole file, including every case that only reads source.
//
// This loads such a module lazily. It reports the missing build only when the module failed to
// resolve a workspace package whose own `dist` is absent, and never on CI, where the build is a
// prerequisite of the lane: any other failure is rethrown, so a broken import still fails.
import { Effect } from 'effect'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { HostOperationFailure, hostNative, hostSync, runHostEffect } from '../tooling/host-effect.ts'

const root = resolve(import.meta.dirname, '../..')

export type WorkspaceModule<T> =
  | { module: T; unbuilt?: undefined }
  | { module?: undefined; unbuilt: string }

export function importAfterWorkspaceBuildEffect<T>(
  load: () => Promise<T>,
  env: Record<string, string | undefined> = process.env,
  workspaceRoot = root
): Effect.Effect<WorkspaceModule<T>, HostOperationFailure> {
  return hostNative(load).pipe(
    Effect.map((module): WorkspaceModule<T> => ({ module })),
    Effect.catch((failure) =>
      Effect.gen(function* () {
        const error = failure.original
        const message = error instanceof Error ? error.message : String(error)
        const name = /Cannot find (?:module|package) '@adea-ai\/([^'/]+)[^']*'/.exec(message)?.[1]
        const directory = name === undefined ? undefined : join('packages', name)
        const rethrow =
          env['CI'] === 'true' ||
          directory === undefined ||
          (yield* hostSync(
            () =>
              !existsSync(join(workspaceRoot, directory, 'package.json')) ||
              existsSync(join(workspaceRoot, directory, 'dist'))
          ))
        if (rethrow) return yield* Effect.fail(failure)
        return {
          unbuilt: `@adea-ai/${name} is not built (${directory}/dist is absent); run \`vp run orch:build\` first, as the unit lane does`,
        }
      })
    )
  )
}

export function importAfterWorkspaceBuild<T>(
  load: () => Promise<T>,
  env: Record<string, string | undefined> = process.env,
  workspaceRoot = root
): Promise<WorkspaceModule<T>> {
  return runHostEffect(importAfterWorkspaceBuildEffect(load, env, workspaceRoot))
}
