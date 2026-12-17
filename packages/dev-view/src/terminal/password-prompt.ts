/**
 * Detects an interactive password, passphrase or PIN prompt on the terminal's active cursor line
 * (for example `user@host's password:`, `[sudo] password for amf:`, `Enter passphrase for key ...:`)
 * so Adea view can offer a masked input with a reveal toggle and send the secret on Enter.
 */

const MAX_PROMPT_LENGTH = 160
const PASSWORD_PROMPT_WORD = /\b(?:pass(?:word|phrase)|pin(?:\s+code)?)\b/i
// Reject structured key/value lines such as JSON `"password":` or `'password':`.
const QUOTED_KEY = /["'](?:pass(?:word|phrase)|pin)["']\s*:$/i

/**
 * Returns a clean label for the prompt (without its trailing colon) when `line` looks like an
 * active password/passphrase/PIN prompt awaiting input, or `undefined` otherwise.
 */
export function detectPasswordPrompt(line: string): string | undefined {
  const trimmed = line.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_PROMPT_LENGTH) return undefined
  if (!trimmed.endsWith(':')) return undefined
  if (!PASSWORD_PROMPT_WORD.test(trimmed)) return undefined
  if (QUOTED_KEY.test(trimmed)) return undefined
  const label = trimmed.slice(0, -1).trim()
  return label.length > 0 ? label : 'Password'
}
