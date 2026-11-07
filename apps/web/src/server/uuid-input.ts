const UUID_V1_TO_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UUID_V1_TO_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** UUIDs accepted by existing account and task request boundaries. */
export function isUuidV1ToV5(value: unknown): value is string {
  return typeof value === 'string' && UUID_V1_TO_V5.test(value)
}

/** UUIDs accepted by existing sharing and retention request boundaries. */
export function isUuidV1ToV8(value: unknown): value is string {
  return typeof value === 'string' && UUID_V1_TO_V8.test(value)
}
