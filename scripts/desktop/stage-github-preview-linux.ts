// Linux preview format packaging for the hosted desktop lane.
//
// The host module for apps/desktop/scripts/stage-github-preview-linux.ts, whose IO runs on Effect.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Effect } from 'effect'

import { checkedHostCommandEffect, hostCommandEffect } from '../tooling/host-command.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')

type LinuxArchitecture = 'x64' | 'arm64'
type PinnedFile = { path: string; sha256: string }

type BuildLinuxFormats = (
  input: {
    architecture: LinuxArchitecture
    privateCandidate: { appName: string; archiveName: string; archiveSize: number }
    tag: string
    sourceSha: string
    expectedSourceSha: string
    sourceDateEpoch: number
    archive: PinnedFile
    tool: PinnedFile
    runtime: PinnedFile
    policy: Readonly<Record<string, unknown>>
    output: string
  },
  host: {
    os: 'linux'
    arch: LinuxArchitecture
    inspectAppArchive: (archive: string) => Promise<void>
    run: (
      name: string,
      values: string[],
      options?: { executable?: string; env?: NodeJS.ProcessEnv }
    ) => Promise<void>
  }
) => Promise<unknown>

const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

function digestEffect(path: string): Effect.Effect<string, HostOperationFailure> {
  return hostNative(async () => {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path)) hash.update(bytes)
    return hash.digest('hex')
  })
}

function loadBuildLinuxFormatsEffect(): Effect.Effect<BuildLinuxFormats, HostOperationFailure> {
  return Effect.gen(function* () {
    const entry = yield* hostSync(() =>
      createRequire(join(desktopRoot, 'package.json')).resolve(
        '@adea-ai/app-framework-release-tools'
      )
    )
    const mod = (yield* hostNative(() => import(pathToFileURL(entry).href))) as {
      buildLinuxFormats: BuildLinuxFormats
    }
    return mod.buildLinuxFormats
  })
}

function stageGithubPreviewLinuxEffect(args: {
  archive: string
  output: string
  tool: string
  runtime: string
  tag: string
  sourceSha: string
}): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const { archive, output, tool, runtime, tag, sourceSha } = args
    const arch = process.arch
    if (process.platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64'))
      return yield* fail('Native Linux hosted packaging is required')
    const root = (yield* hostCommandEffect('git', ['rev-parse', '--show-toplevel'], {
      capture: true,
    })).stdout.trim()
    const gitEffect = (gitArgs: readonly string[]) =>
      checkedHostCommandEffect('git', ['-C', root, ...gitArgs], { capture: true }).pipe(
        Effect.mapError(
          () => new HostOperationFailure(new Error('Cannot verify the hosted Linux source'))
        )
      )
    if ((yield* gitEffect(['rev-parse', 'HEAD'])) !== sourceSha || !isAbsolute(root))
      return yield* fail('Linux preview policy checkout differs from the admitted protected source')
    const policyPath = 'packaging/linux-candidate/' + arch + '.json'
    const current = yield* hostNative(() => readFile(resolve(root, policyPath), 'utf8'))
    if (current.trim() !== (yield* gitEffect(['show', sourceSha + ':' + policyPath])))
      return yield* fail('Linux preview packaging policy was changed after checkout')
    const { schema, renderer, appimagetoolSha256, runtimeSha256, policy } = JSON.parse(current) as {
      schema?: unknown
      renderer?: unknown
      appimagetoolSha256?: string
      runtimeSha256?: string
      policy?: Record<string, unknown>
    }
    const archiveSize = (yield* hostNative(() => lstat(archive))).size
    if (
      schema !== 'linux-format-build-policy/v1' ||
      renderer !== 'cef' ||
      policy?.bundleRoot !== 'Adea' ||
      policy?.desktopId !== 'dev.adea.desktop' ||
      !appimagetoolSha256 ||
      !/^[a-f0-9]{64}$/.test(appimagetoolSha256) ||
      !runtimeSha256 ||
      !/^[a-f0-9]{64}$/.test(runtimeSha256) ||
      basename(archive) !== 'Adea-' + tag + '-linux-' + arch + '.tar.zst' ||
      archiveSize < 1 ||
      archiveSize > 1024 ** 3
    )
      return yield* fail('Invalid source-bound Linux preview format policy or archive')
    const archiveSha256 = yield* digestEffect(archive)
    const sourceDateEpoch = Number(yield* gitEffect(['show', '-s', '--format=%ct', sourceSha]))
    const buildLinuxFormats = yield* loadBuildLinuxFormatsEffect()
    yield* hostNative(() =>
      buildLinuxFormats(
        {
          architecture: arch,
          privateCandidate: { appName: 'Adea', archiveName: basename(archive), archiveSize },
          tag,
          sourceSha,
          expectedSourceSha: sourceSha,
          sourceDateEpoch,
          archive: { path: archive, sha256: archiveSha256 },
          tool: { path: tool, sha256: appimagetoolSha256 },
          runtime: { path: runtime, sha256: runtimeSha256 },
          policy,
          output,
        },
        {
          os: 'linux',
          arch,
          inspectAppArchive: async (copy: string) => {
            if ((await runHostEffect(digestEffect(copy))) !== archiveSha256)
              throw new Error('Linux packaging input differs from the inspected staged archive')
          },
          run: async (
            name: string,
            values: string[],
            options?: { executable?: string; env?: NodeJS.ProcessEnv }
          ) => {
            const command =
              name === 'dpkg-deb'
                ? '/usr/bin/dpkg-deb'
                : name === 'tar'
                  ? '/usr/bin/tar'
                  : name === 'appimagetool'
                    ? options?.executable
                    : undefined
            if (!command || !isAbsolute(command))
              throw new Error('Unexpected native Linux packaging tool')
            const result = await runHostEffect(
              hostCommandEffect(command, values, {
                env: { PATH: '/usr/bin:/bin', ...options?.env },
                timeoutMs: 600_000,
              })
            )
            if (result.status !== 0)
              throw new Error('Native Linux preview packaging failed: ' + name)
          },
        }
      )
    )
  })
}

/** Only called after the shared Framework and Adea gates inspect the exact staged archive. */
export function stageGithubPreviewLinux(args: {
  archive: string
  output: string
  tool: string
  runtime: string
  tag: string
  sourceSha: string
}): Promise<void> {
  return runHostEffect(stageGithubPreviewLinuxEffect(args))
}
