// The developer app's stable checkout: a git worktree at `origin/main`, refreshed on every launch.
//
// The live app used to run from the GitButler workspace, so it showed whatever the applied branches
// merged to, and a bad merge resolution there broke the window with no warning. This launcher keeps
// a separate worktree (`Adea (Dev)`, beside this checkout by default) checked out at `origin/main`
// and hands off to the same live runner in it:
//
//   bun run desktop:live:install --main   # the installed "Adea (Dev)" app runs this
//   bun apps/desktop/scripts/live-main.ts --hosted
//
// The only update it performs is a fast-forward: `git fetch origin main` then `git reset --hard
// origin/main`. Local edits in the worktree are never discarded; the launcher refuses instead,
// except a lockfile only its own install rewrote, which is restored to HEAD first.
// `desktop:live` in the main checkout still runs the workspace, for previewing a branch.
//
// The implementation is the host module scripts/desktop/live-main.ts, whose IO runs on Effect;
// this file stays the entry `bun run desktop:main` and the installed launcher run.
import { main } from '../../../scripts/desktop/live-main.ts'

await main(process.argv.slice(2))
