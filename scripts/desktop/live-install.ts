// Installs the "Adea (Dev)" launcher in /Applications, so the developer app opens from Spotlight,
// Launchpad or the Dock like any other app (live-launcher.ts). Opening it shows its Dock icon and a
// progress window at once, runs `bun run desktop:live` in this checkout (the Vite dev server and the
// shell), and quits once the Adea (Dev) window is up; quitting that window stops both. A click while
// it runs brings the window forward. Output goes to ~/Library/Logs/Adea (Dev).log (the previous
// launch's beside it, .log.1).
//
//   bun run desktop:live:install            # the hosted cloud (https://octy.ink)
//   bun run desktop:live:install --local    # the local web dev server
//   ADEA_LIVE_APP_DIR=/Applications/ADEs bun run desktop:live:install --main
//
// The program runs on Effect here (host tooling); apps/desktop/scripts/live-install.ts is the entry
// point that calls `main`.
import { developerAppIdentity } from '@adea-ai/app-framework/developer-app'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import { installLauncherEffect } from './live-launcher.ts'

/** The repository root: this file sits two directories below it. */
const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** Install the launcher for `argv` (`--local`, `--main`) and print where it went. */
export const mainEffect = (
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, HostOperationFailure> =>
  Effect.gen(function* () {
    const local = argv.includes('--local')
    // --main installs the launcher the way a maintainer runs the app day to day: from a worktree that
    // tracks origin/main and is fast-forwarded on every launch, so the window is always CI-verified
    // code rather than the local workspace's merge of applied branches. `desktop:live` still runs the
    // workspace when a branch needs previewing in the app.
    const mainWorktree = argv.includes('--main')

    // The developer app is "Adea (Dev)", `dev.adea.desktop.live`; its launcher shares the name and
    // adds `.launcher` to the identifier, which the bundle hands a launch of its own to
    // (shell/src/developer-handoff.ts).
    const identity = developerAppIdentity({ name: 'Adea', identifier: 'dev.adea.desktop' })
    const { app, log } = yield* installLauncherEffect({
      name: identity.name,
      identifier: `${identity.identifier}.launcher`,
      windowIdentifier: identity.identifier,
      checkout: repositoryRoot,
      command: mainWorktree
        ? ['bun', 'run', 'desktop:main', ...(local ? [] : ['--hosted'])]
        : ['bun', 'run', 'desktop:live', ...(local ? [] : ['--hosted'])],
      // The violet colourway, the same icon the developer app uses.
      icon: join(repositoryRoot, 'apps/desktop/shell/resources/app-icons/violet.png'),
      directory: environment.ADEA_LIVE_APP_DIR,
    })

    yield* hostSync(() =>
      console.log(
        `Installed ${app} (${mainWorktree ? 'main worktree, fast-forwarded on launch' : 'live workspace'}, ${
          local ? 'local' : 'hosted'
        } cloud). Logs: ${log}`
      )
    )
  })

/** Install the launcher; a failure throws the original error, as the script always did. */
export function main(argv: readonly string[]): void {
  runHostSync(mainEffect(argv))
}
