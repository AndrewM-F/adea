// Preflight for the live developer app (Adea (Dev)).
//
// The app runs the checkout, so it is only as current as the GitButler workspace under it.
// The framework's workspace follower already re-pulls every few minutes and restarts on
// dependency changes, but it cannot see two things this module fixes before the first build:
//
//  1. `but pull` does not fetch when the target branch has no upstream. A checkout whose
//     `main` tracks nothing therefore never learns that origin/main moved: the follower
//     reports "current" forever and the app quietly builds week-old code.
//  2. A previous instance that died without shutting down leaves its per-shell helpers (for
//     example `herdr-core connect`, pi-host, Electrobun's launcher) holding the lease and web
//     data; reap them while leaving durable `herdr-core serve` / `herdr-core hold` processes
//     untouched so running terminals and agents survive restarts.
//     and CEF where the build bundles it) reparented to launchd. The next launch then never becomes the instance owner.
//
// Everything here is a small, testable decision plus a thin command runner; the caller
// decides what to do with the results.
//
// The implementation is the host module scripts/desktop/live-preflight.ts, which runs this IO on
// Effect; the desktop shell itself never imports Effect, so this file only re-exports it.
export * from '../../../scripts/desktop/live-preflight.ts'
