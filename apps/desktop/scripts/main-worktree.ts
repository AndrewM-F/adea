// The managed main worktree's update: fast-forward only.
//
// `live-main.ts` refreshes the worktree on every launch with this, and the same rules keep the
// in-app "Pull latest changes" (apps/desktop/shell/src/dev-pull.ts) honest:
//
//   1. refuse local changes (a merge would overwrite them or stop halfway), and restore nothing:
//      an install's lockfile rewrite is indistinguishable from a person's edit (#283);
//   2. fetch `origin/main`;
//   3. refuse unless the current HEAD is an ancestor of it — a clean checkout can still hold
//      commits of its own, or a diverged history, and nothing here may move HEAD off them;
//   4. `git merge --ff-only`, which is the only operation that cannot rewrite anything.
//
// Never `reset --hard`: "clean" does not mean "no commits".
//
// The implementation is the host module scripts/desktop/main-worktree.ts, whose IO runs on Effect;
// this file keeps the desktop path its callers and tests import.
export * from '../../../scripts/desktop/main-worktree.ts'
