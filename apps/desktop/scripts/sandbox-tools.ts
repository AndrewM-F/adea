// Stages the sandbox tools for the shell build (Linux static bwrap/socat/rg and Windows srt-win).
//
// The implementation lives in the host module scripts/desktop/sandbox-tools.ts, where its IO runs
// on Effect; this file only re-exports it.
export * from '../../../scripts/desktop/sandbox-tools.ts'
