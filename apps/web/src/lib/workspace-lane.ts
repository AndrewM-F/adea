declare const __ADEA_DESKTOP_COMPONENTS__: boolean
// True only in the browser suite's server build (vite.e2e.config.ts): that build keeps the workspace
// (its client has __ADEA_DESKTOP_COMPONENTS__), so its Worker must admit the root to it as the dev
// server does. Every other build defines it false, so this folds to the constant above; `typeof`
// covers code run without a build (bun test).
declare const __ADEA_E2E_WORKSPACE_LANE__: boolean

/**
 * True where the root renders the desktop workspace: the desktop build and local development
 * (which keeps it for the browser tests). False in the build octy.ink serves, which is Octy alone.
 */
export const WORKSPACE_LANE: boolean =
  __ADEA_DESKTOP_COMPONENTS__ ||
  (typeof __ADEA_E2E_WORKSPACE_LANE__ !== 'undefined' && __ADEA_E2E_WORKSPACE_LANE__)
