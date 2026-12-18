// Live desktop: runs the shell from this checkout with the UI on a Vite dev
// server, so edits anywhere in the checkout show up in the open window.
//
// - UI edits (apps/web, packages/*) hot-reload through Vite, in place.
// - Shell edits (apps/desktop/shell/src) restart the shell process.
//
// With GitButler the checkout is every applied branch merged together,
// uncommitted edits included, so this window is the combined state of all
// of them. It keeps its own data folder and port, so it runs beside an installed Adea.
//
//   bun run desktop:live            # cloud: the local web dev server (localhost:3000)
//   bun run desktop:live --hosted   # cloud: the hosted origin (deliberate opt-in)
//
// On macOS the window is WKWebView (shell/src/desktop-renderer.ts), so there is no CDP endpoint
// and no remote-debugging port. Inspect the UI with right-click > Inspect Element in this
// developer app's window; release builds do not offer it.
//
// The runner itself is the host module scripts/desktop/live.ts, whose IO runs on Effect. This file
// stays the process entry: the shell looks for it by path (pgrep), the launcher runs it, and
// live-main.ts checks that it knows ADEA_LIVE_MAIN_WORKTREE before handing a pinned worktree to it.
import { main } from '../../../scripts/desktop/live.ts'

await main({
  hosted: process.argv.includes('--hosted'),
  // The managed main worktree (live-main.ts sets this) is not a GitButler workspace, so the runner
  // follows nothing there.
  mainWorktree: process.env.ADEA_LIVE_MAIN_WORKTREE === '1',
  shellEnvironment: {
    // Only this developer app offers Inspect Element: the framework's patched macOS wrapper turns
    // WebKit's developer extras on for this variable alone (its WEBKIT_DEVELOPER_EXTRAS_VARIABLE),
    // and no release build sets it.
    ELECTROBUN_WEBKIT_DEVELOPER_EXTRAS: '1',
  },
})
