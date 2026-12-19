// Builds and runs the desktop shell (Electrobun 2.x: Bun main process; the system
// webview on macOS and Windows, CEF on Linux).
// The single-UI client is built first (apps/web's TanStack Start SPA output),
// then the shell bundles it.
//
// The implementation lives in the host module scripts/desktop/shell.ts, where its IO runs on
// Effect; the desktop shell never imports Effect, so this entry only runs `main`.
import { main } from '../../../scripts/desktop/shell.ts'

await main(process.argv.slice(2), process.env)
