/** The offline store's name and parts, for the page and the service worker. */
export const OFFLINE_DATABASE = 'octy-offline'
export const OFFLINE_STORES = ['meta', 'responses', 'drafts', 'outbox'] as const
/** Set while nobody has been confirmed as the owner of what is kept: nothing opens until then. */
export const OFFLINE_LOCK = 'locked'
