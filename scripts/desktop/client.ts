// Builds the single UI the desktop shell serves: the web app's TanStack Start
// SPA output (`apps/web/dist-desktop/client`). There is no desktop-only client
// build. The cloud origin is validated here against the canonical
// `cloud-config.ts` value and injected into the web build, so every origin
// consumer in the desktop lane derives from one literal.
//
// The host module for apps/desktop/scripts/client.ts, whose IO runs on Effect.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import {
  DESKTOP_TARGET_FILE,
  desktopBuildTarget,
  serializeDesktopTarget,
} from '../../apps/desktop/scripts/cloud-config.ts'
import { hostCommandEffect } from '../tooling/host-command.ts'
import { type HostOperationFailure, hostSync, runHostMain } from '../tooling/host-effect.ts'
import { leaveOutHomeScenes } from './desktop-home-scenes.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const webRoot = join(repositoryRoot, 'apps', 'web')

function runStepEffect(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: Readonly<Record<string, string | undefined>> } = {}
): Effect.Effect<number, HostOperationFailure> {
  return hostCommandEffect(command, args, {
    cwd: options.cwd,
    env: options.env ? { ...options.env } : undefined,
  }).pipe(Effect.map((result) => result.status))
}

function mainEffect(): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    // Release builds (ADEA_DESKTOP_RELEASE_BUILD=true, set by the production
    // release or exact-head draft qualification workflow) default to the hosted
    // origin. Only the production release workflow can publish the resulting
    // artifact. Every other build targets the local dev server unless a hosted
    // origin is named and explicitly allowed. The one decision is recorded next
    // to the client (DESKTOP_TARGET_FILE), so the shell that serves this client,
    // packaged or not, reads it instead of inferring it.
    const target = yield* hostSync(() =>
      desktopBuildTarget({
        explicit: process.env.VITE_ADEA_CLOUD_ORIGIN ?? process.env.ADEA_CLOUD_ORIGIN,
        release: process.env.ADEA_DESKTOP_RELEASE_BUILD === 'true',
        allowHosted: process.env.ADEA_ALLOW_HOSTED_CLOUD,
      })
    )

    // The web bundle reads the `dist` of the workspace packages that ship no Solid
    // source, and the shell bundled after this client (and its typecheck) reads its
    // own dependencies' `dist`; those are built first. The Solid packages' library
    // builds serve tests only, so this lane leaves them out (scripts/orchestration/orch-graph.ts).
    const depsStatus = yield* runStepEffect('bun', ['run', 'build:desktop-client-deps'], {
      cwd: repositoryRoot,
    })
    if (depsStatus !== 0) {
      process.exitCode = depsStatus
      return
    }
    const buildStatus = yield* runStepEffect('bun', ['run', 'desktop:build'], {
      cwd: webRoot,
      env: { ...process.env, ADEA_DESKTOP_CLOUD_ORIGIN: target.cloudOrigin },
    })
    if (buildStatus !== 0) {
      process.exitCode = buildStatus
      return
    }
    const clientRoot = join(webRoot, 'dist-desktop', 'client')
    yield* hostSync(() => mkdirSync(clientRoot, { recursive: true }))
    yield* hostSync(() =>
      writeFileSync(join(clientRoot, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))
    )
    // Require a fresh Vite map before generating preloads. Keep it with the build
    // evidence, outside the client directory Electrobun copies into the app.
    yield* hostSync(() =>
      renameSync(
        join(clientRoot, '.vite/manifest.json'),
        join(webRoot, 'dist-desktop/.checks/vite-manifest.json')
      )
    )
    const preloadStatus = yield* runStepEffect(
      'bun',
      ['scripts/desktop/desktop-preloads.ts', 'apps/web/dist-desktop/client'],
      { cwd: repositoryRoot }
    )
    if (preloadStatus !== 0) {
      process.exitCode = preloadStatus
      return
    }
    // A client for the local dev server keeps the scenes: that server may not be running.
    if (target.mode !== 'local') yield* hostSync(() => leaveOutHomeScenes(clientRoot))
    const simStatus = yield* runStepEffect(
      'node',
      ['scripts/checks/check-desktop-sim-payload.ts', '--client', 'apps/web/dist-desktop/client'],
      { cwd: repositoryRoot }
    )
    if (simStatus !== 0) {
      process.exitCode = simStatus
      return
    }
    const cssStatus = yield* runStepEffect(
      'node',
      ['scripts/checks/check-client-css-urls.ts', '--client', 'apps/web/dist-desktop/client'],
      { cwd: repositoryRoot }
    )
    if (cssStatus !== 0) {
      process.exitCode = cssStatus
      return
    }
    // The desktop budget gate: the client policy checks, the workspace graph invariants and the
    // measured caps in scripts/build/client-bundle-budgets.ts. Every desktop client build runs it,
    // so the e2e lane's headless shell and the release lane enforce it too.
    const budgetStatus = yield* runStepEffect('bun', ['run', 'start:check-desktop-bundle'], {
      cwd: webRoot,
    })
    if (budgetStatus !== 0) {
      process.exitCode = budgetStatus
      return
    }
    yield* Effect.sync(() =>
      console.log(
        `desktop client: ${clientRoot} (${target.mode} build, cloud origin ${target.cloudOrigin})`
      )
    )
  })
}

export function main(): Promise<void> {
  return runHostMain(mainEffect())
}
