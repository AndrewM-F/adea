// Private staging only. This neither publishes nor qualifies an installer as OS-trusted.
//
// The host module for apps/desktop/scripts/stage-github-preview.ts, whose IO runs on Effect.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  inspectStagedStep,
  releasePlatform,
  stageBuildStep,
} from '@adea-ai/app-framework/release-steps'
import { Effect } from 'effect'

import {
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from '../release/hosted-desktop-evidence.ts'
import { hostCommandEffect } from '../tooling/host-command.ts'
import { HostOperationFailure, hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'
import {
  githubPreviewStageConfig,
  type DesktopReleaseConfig,
} from '../../apps/desktop/scripts/github-release-config.ts'
import { stageGithubPreviewLinux } from './stage-github-preview-linux.ts'
import {
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  verifyReleasePayload,
} from './verify-release-payload.ts'

const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

function mainEffect(
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const [directory, tool, runtime, output, ...extra] = argv
    if (!directory || extra.length) return yield* fail('Invalid private output arguments')
    const identity = yield* hostSync(() => readDispatch(env))
    yield* hostNative(() => verifyGitlabTag(identity))
    const proof = yield* hostNative(() => verifyGitlabAdmission(identity))
    const platform = yield* hostSync(() => releasePlatform(env.DESKTOP_PLATFORM))
    const legacy = JSON.parse(
      yield* hostNative(() => readFile('release-config.json', 'utf8'))
    ) as DesktopReleaseConfig
    const config = yield* hostSync(() => githubPreviewStageConfig(legacy, proof))
    const context = { env, config: config as never, tag: identity.tag, platform, local: true }
    yield* hostNative(() => stageBuildStep(context, directory, 'shell/artifacts'))
    const { archive } = yield* hostNative(() => inspectStagedStep(context, directory))
    const patchedNativeWrapper = yield* hostNative(() => nativeWrapperProvenanceBytes(platform))
    const patchedLinuxActivationHelper = yield* hostNative(() =>
      linuxActivationProvenanceBytes(platform, archive)
    )
    yield* hostSync(() =>
      verifyReleasePayload(platform, archive, {
        patchedNativeWrapper,
        patchedLinuxActivationHelper,
      })
    )
    if (platform.startsWith('linux-')) {
      if (!tool || !runtime || !output)
        return yield* fail('Linux staging requires both pinned native packaging tools')
      yield* hostNative(() =>
        stageGithubPreviewLinux({
          archive,
          output,
          tool,
          runtime,
          tag: identity.tag,
          sourceSha: identity.sourceSha,
        })
      )
    } else if (tool || runtime || output) {
      return yield* fail('Non-Linux staging cannot request Linux packaging')
    }
    if (platform === 'windows-x64') {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const temporary = yield* Effect.acquireRelease(
            hostNative(() => mkdtemp(join(tmpdir(), 'adea-private-stage-config-'))),
            (dir) => hostNative(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignore)
          )
          const path = join(temporary, 'stage.json')
          yield* hostNative(() =>
            writeFile(path, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
          )
          const result = yield* hostCommandEffect(process.execPath, [
            'node_modules/@adea-ai/app-framework-release-tools/dist/cli.js',
            'stage-windows-standalone',
            path,
            identity.tag,
            directory,
          ])
          if (result.status !== 0) return yield* fail('Windows standalone Setup EXE staging failed')
        })
      )
    }
  })
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return runHostMain(mainEffect(argv, env))
}
