// Installs the "Adea (Dev)" launcher (the framework's developer app launcher) in
// /Applications, so the developer app opens from Spotlight, Launchpad or the Dock
// like any other app. Opening it runs `bun run desktop:live` in this checkout (the
// Vite dev server and the shell); quitting the Adea (Dev) window stops both. Output
// goes to ~/Library/Logs/Adea (Dev).log.
//
//   bun run desktop:live:install            # the hosted cloud (https://octy.ink)
//   bun run desktop:live:install --local    # the local web dev server
import { installDeveloperAppLauncher } from '@adea-ai/app-framework/developer-app'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = dirname(dirname(dirname(here)))
const local = process.argv.includes('--local')

const { app, log } = installDeveloperAppLauncher({
  config: {
    name: 'Adea',
    identifier: 'dev.adea.desktop',
    // The violet colourway, the same icon the developer app uses.
    icon: join(repositoryRoot, 'apps/desktop/shell/resources/app-icons/violet.png'),
  },
  checkout: repositoryRoot,
  command: ['bun', 'run', 'desktop:live', ...(local ? [] : ['--hosted'])],
  directory: process.env.ADEA_LIVE_APP_DIR,
})

console.log(`Installed ${app} (${local ? 'local' : 'hosted'} cloud). Logs: ${log}`)
