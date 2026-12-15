import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { hostCommandEffect, type HostCommandOptions } from '../tooling/host-command.ts'
import { hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
export interface CloudflareBuildOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  spawnProcess?: HostCommandOptions['spawnProcess']
  signal?: AbortSignal
}

// The deploy workflow invokes this build directly. It installs the locked tree,
// builds the workspace inputs, then emits the Worker and public client assets.
export function buildCloudflareEffect({
  root = repositoryRoot,
  env = process.env,
  spawnProcess,
}: CloudflareBuildOptions = {}) {
  return Effect.gen(function* () {
    const childEnv = { ...env }
    const run = (args: readonly string[], cwd = root) =>
      hostCommandEffect('bun', args, { cwd, env: childEnv, spawnProcess })
    for (const args of [
      ['install', '--frozen-lockfile'],
      ['run', 'build:web-bundle-deps'],
    ]) {
      const result = yield* run(args)
      if (result.status !== 0) return result.status
    }
    // Explicit deployment identities win; a missing Git checkout simply leaves
    // the optional release label unset, as in the previous build entrypoint.
    if (!childEnv.DEPLOY_GIT_COMMIT_SHA) {
      const revision = yield* hostCommandEffect('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        env: childEnv,
        capture: true,
        spawnProcess,
      }).pipe(Effect.orElseSucceed(() => ({ status: 1, stdout: '', stderr: '' })))
      if (revision.status === 0 && revision.stdout.trim())
        childEnv.DEPLOY_GIT_COMMIT_SHA = revision.stdout.trim()
    }
    if (childEnv.DEPLOY_GIT_COMMIT_SHA && !childEnv.ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA)
      childEnv.ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA = childEnv.DEPLOY_GIT_COMMIT_SHA
    const result = yield* run(['run', '--cwd', resolve(root, 'apps/web'), 'build'])
    return result.status
  })
}
export const buildCloudflare = (options: CloudflareBuildOptions = {}) =>
  runHostEffect(buildCloudflareEffect(options), options.signal)
export const runCloudflareBuildMain = (options?: CloudflareBuildOptions) =>
  runHostMain(
    buildCloudflareEffect(options).pipe(
      Effect.flatMap((code) =>
        hostSync(() => {
          process.exitCode = code
        })
      )
    )
  )

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await runCloudflareBuildMain()
