// Builds and runs the desktop shell (Electrobun 2.x: Bun main process; the system
// webview on macOS and Windows, CEF on Linux).
// The single-UI client is built first (apps/web's TanStack Start SPA output),
// then the shell bundles it.
//
// The host module for apps/desktop/scripts/shell.ts, whose IO runs on Effect.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import { hostCommandEffect } from '../tooling/host-command.ts'
import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostMain,
} from '../tooling/host-effect.ts'
import { stageShellBuildInputs } from './stage-shell.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const desktopRoot = join(repositoryRoot, 'apps', 'desktop')
const shellRoot = join(desktopRoot, 'shell')

function mainEffect(
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const mode = argv[0] ?? 'build'

    if (mode !== 'dev' && mode !== 'build') {
      yield* Effect.sync(() => console.error('usage: bun scripts/shell.ts <dev|build>'))
      process.exitCode = 1
      return
    }

    if (!(yield* hostSync(() => existsSync(join(shellRoot, 'node_modules', 'electrobun'))))) {
      yield* Effect.sync(() => console.log('installing shell dependencies…'))
      const install = yield* hostCommandEffect('bun', ['install'], { cwd: shellRoot })
      if (install.status !== 0) {
        process.exitCode = install.status
        return
      }
    }

    // The single-UI client must exist before the shell bundles it.
    const client = yield* hostCommandEffect('bun', ['run', 'shell:client:build'], {
      cwd: desktopRoot,
    })
    if (client.status !== 0) {
      process.exitCode = client.status
      return
    }

    // The sidecar bundle, the framework's update helper and the pinned Pi host the copy stage packages.
    yield* hostNative(() => stageShellBuildInputs())

    const run = yield* hostCommandEffect(
      'bunx',
      ['--bun', 'electrobun', mode === 'dev' ? 'dev' : 'build'],
      { cwd: shellRoot, env }
    )
    process.exitCode = run.status
  })
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return runHostMain(mainEffect(argv, env))
}
