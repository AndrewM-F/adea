/**
 * The portable-export size bound, kept apart from the validator in `./portable-export` so the
 * web client can preflight a file without bundling the whole contract (about 36 KB of source).
 */
/** The API reads and emits portable bundles through the same exact byte bound. */
export const PORTABLE_WORKSPACE_EXPORT_MAX_BYTES = 8 * 1024 * 1024
