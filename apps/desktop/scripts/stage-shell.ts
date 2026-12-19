// Inputs the Electrobun `copy` stage (shell/electrobun.config.ts) packages
// beside the client, staged before every shell build.
//
// The implementation lives in the host module scripts/desktop/stage-shell.ts, where its IO runs on
// Effect; the desktop shell itself never imports Effect, so this file only re-exports it.
export * from '../../../scripts/desktop/stage-shell.ts'
