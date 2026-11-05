import type { ImportedCookie } from './cookie-import'

/** Shared import-source and import-plan bounds from the Dev Runtime spec. */
export const COOKIE_IMPORT_MAX_COOKIES = 10_000
export const COOKIE_IMPORT_MAX_SERIALIZED_BYTES = 16 * 1024 * 1024

/** The wire size of the exact JSON cookie representation, measured in UTF-8 bytes. */
export function serializedCookieByteLength(cookies: readonly ImportedCookie[]): number {
  return new TextEncoder().encode(JSON.stringify(cookies)).byteLength
}
