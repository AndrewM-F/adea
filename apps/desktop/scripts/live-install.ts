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
// The program lives in the host module scripts/desktop/live-install.ts, where it runs on Effect.
import { main } from '../../../scripts/desktop/live-install.ts'

main(process.argv.slice(2))
