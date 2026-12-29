// Text as a Linux keyring keeps it. A keyring without a password (Omarchy's default, for one) is a
// plain-text file that gnome-keyring writes without escaping and reads back with escapes: a value
// with a backslash comes back empty, spaces at an end are lost, and a line break makes the whole file
// unreadable. Such a value is kept as base64 behind a prefix instead; every other one as it is.
import type { BunSecretsApi } from './dev-runtime/vault'

const PREFIX = 'adea-base64:'

/** Whether the value comes back from a plain-text keyring as it went in. */
const survives = (value: string) =>
  // eslint-disable-next-line no-control-regex
  !/[\\\u0000-\u001f\u007f]|^\s|\s$/.test(value) && !value.startsWith(PREFIX)

export const toKeyringText = (value: string): string =>
  survives(value) ? value : PREFIX + Buffer.from(value, 'utf8').toString('base64')

export const fromKeyringText = (stored: string): string => {
  if (!stored.startsWith(PREFIX)) return stored
  const decoded = Buffer.from(stored.slice(PREFIX.length), 'base64').toString('utf8')
  // Base64 decoding is permissive. Keep legacy literals unless the writer could have
  // produced these exact bytes. A literal identical to a valid encoding remains ambiguous.
  return toKeyringText(decoded) === stored ? decoded : stored
}

/** Bun.secrets for a Linux keyring: every value is stored in a form the keyring gives back whole. */
export function keyringTextSecrets(secrets: BunSecretsApi): BunSecretsApi {
  const { delete: remove } = secrets
  return {
    get: async (options) => {
      const stored = await secrets.get(options)
      return stored === null ? null : fromKeyringText(stored)
    },
    set: ({ service, name, value }) => secrets.set({ service, name, value: toKeyringText(value) }),
    ...(remove ? { delete: (options) => remove.call(secrets, options) } : {}),
  }
}
