// Stages the pinned Herdr Core binary (shell/src/herdr-core/pin.json) for a platform target.
//
// The implementation lives in the host module scripts/desktop/herdr-core.ts, where its IO runs on
// Effect; the desktop shell itself never imports Effect, so this file only re-exports it.
export * from '../../../scripts/desktop/herdr-core.ts'
