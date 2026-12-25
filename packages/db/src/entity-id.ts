const ENTITY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * Whether a uuid column can be asked for this id. PostgreSQL fails the whole query for any other
 * text, so an id from a URL is checked here and simply names nothing.
 */
export const isEntityId = (value: string): boolean => ENTITY_ID.test(value)
