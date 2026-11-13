declare const __ADEA_DESKTOP_COMPONENTS__: boolean

/**
 * True where the root renders the desktop workspace: the desktop build and local development
 * (which keeps it for the browser tests). False in the build octy.ink serves, which is Octy alone.
 */
export const WORKSPACE_LANE: boolean = __ADEA_DESKTOP_COMPONENTS__
