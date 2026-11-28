// Installs the "Adea (Dev)" launcher in /Applications, so the developer app opens from Spotlight,
// Launchpad or the Dock like any other app (live-launcher.mjs). Opening it shows its Dock icon and a
// progress window at once, runs `bun run desktop:live` in this checkout (the Vite dev server and the
// shell), and quits once the Adea (Dev) window is up; quitting that window stops both. A click while
// it runs brings the window forward. Output goes to ~/Library/Logs/Adea (Dev).log (the previous
// launch's beside it, .log.1).
//
//   bun run desktop:live:install            # the hosted cloud (https://octy.ink)
//   bun run desktop:live:install --local    # the local web dev server
//   ADEA_LIVE_APP_DIR=/Applications/ADEs bun run desktop:live:install --main
import { developerAppIdentity } from '@adea-ai/app-framework/developer-app'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { installLauncher } from './live-launcher.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = dirname(dirname(dirname(here)))
const local = process.argv.includes('--local')
// --main installs the launcher the way a maintainer runs the app day to day: from a worktree that
// tracks origin/main and is fast-forwarded on every launch, so the window is always CI-verified
// code rather than the local workspace's merge of applied branches. `desktop:live` still runs the
// workspace when a branch needs previewing in the app.
const mainWorktree = process.argv.includes('--main')

// The developer app is "Adea (Dev)", `dev.adea.desktop.live`; its launcher shares the name and
// adds `.launcher` to the identifier, which the bundle hands a launch of its own to
// (shell/src/developer-handoff.ts).
const identity = developerAppIdentity({ name: 'Adea', identifier: 'dev.adea.desktop' })
const { app, log } = installLauncher({
  name: identity.name,
  identifier: `${identity.identifier}.launcher`,
  windowIdentifier: identity.identifier,
  checkout: repositoryRoot,
  command: mainWorktree
    ? ['bun', 'run', 'desktop:main', ...(local ? [] : ['--hosted'])]
    : ['bun', 'run', 'desktop:live', ...(local ? [] : ['--hosted'])],
  // The violet colourway, the same icon the developer app uses.
  icon: join(repositoryRoot, 'apps/desktop/shell/resources/app-icons/violet.png'),
  directory: process.env.ADEA_LIVE_APP_DIR,
})

console.log(
  `Installed ${app} (${mainWorktree ? 'main worktree, fast-forwarded on launch' : 'live workspace'}, ${
    local ? 'local' : 'hosted'
  } cloud). Logs: ${log}`
)
