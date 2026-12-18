// The developer app's live runner lifecycle: the workspace follower, process-group drains and shell
// restarts. The implementation is the host module scripts/desktop/live-workspace.ts, whose IO runs
// on Effect; this file keeps the desktop path live.ts and the tests import.
export * from '../../../scripts/desktop/live-workspace.ts'
