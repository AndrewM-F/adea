import { cp, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../../tooling/host-effect.ts'

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const scenes = [
  ['hq-home', 'home'],
  ['hq-work', 'work'],
] as const
const missing = (failure: HostOperationFailure) =>
  typeof failure.original === 'object' &&
  failure.original !== null &&
  'code' in failure.original &&
  failure.original.code === 'ENOENT'
export interface SyncAssetsOptions {
  root?: string
  signal?: AbortSignal
  renamePath?: typeof rename
  copyDirectory?: typeof cp
}

// Only public manifests are copied. A private, scoped staging directory sits
// outside public/, where simultaneous web/desktop builds cannot enumerate it.
export function syncAssetsEffect({
  root = repositoryRoot,
  renamePath = rename,
  copyDirectory = cp,
}: SyncAssetsOptions = {}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const webRoot = resolve(root, 'apps/web')
      const publicAssets = resolve(webRoot, 'public/assets')
      const protocolData = resolve(root, 'packages/spatial/data')
      const owner = yield* Effect.acquireRelease(
        hostNative(() => mkdtemp(resolve(webRoot, '.assets.sync-'))).pipe(
          Effect.map((directory) => ({ directory, preserveBackup: false }))
        ),
        (owned) =>
          owned.preserveBackup
            ? Effect.void
            : Effect.promise(() => rm(owned.directory, { recursive: true, force: true }))
      )
      const ownedRoot = owner.directory
      const staging = resolve(ownedRoot, 'staged')
      const backup = resolve(ownedRoot, 'previous')
      yield* hostNative(() => mkdir(staging))
      yield* Effect.forEach(
        scenes,
        ([scene, directory]) =>
          hostNative(() =>
            copyDirectory(resolve(protocolData, directory), resolve(staging, 'worlds', scene), {
              recursive: true,
              force: true,
            })
          ),
        { discard: true }
      )
      // Keep the replacement and rollback indivisible with respect to interruption.
      // Never reap another live build's staging tree or overwrite its publication.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const hadPrevious = yield* hostNative(() => renamePath(publicAssets, backup)).pipe(
            Effect.as(true),
            Effect.catchIf(missing, () => Effect.succeed(false))
          )
          owner.preserveBackup = hadPrevious
          yield* hostNative(() => renamePath(staging, publicAssets)).pipe(
            Effect.catch((error) =>
              (hadPrevious
                ? Effect.gen(function* () {
                    const current = yield* hostNative(() => lstat(publicAssets)).pipe(
                      Effect.catchIf(missing, () => Effect.succeed(undefined))
                    )
                    if (current) return
                    yield* hostNative(() => renamePath(backup, publicAssets))
                    owner.preserveBackup = false
                  }).pipe(Effect.orElseSucceed(() => undefined))
                : Effect.void
              ).pipe(Effect.andThen(Effect.fail(error)))
            )
          )
          owner.preserveBackup = false
        })
      )
      yield* hostSync(() => console.log(`Synced HQ scene manifests to ${publicAssets}`))
    })
  )
}
export const syncAssets = (options: SyncAssetsOptions = {}) =>
  runHostEffect(syncAssetsEffect(options), options.signal)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await runHostMain(syncAssetsEffect())
