import type { RuntimeEvent } from '../../../../../../packages/types/src/dev-runtime'

export function filteredTranscriptText(text: string): string {
  const filtered = text
    .toWellFormed()
    .replace(
      /-----BEGIN [^-\r\n]{1,64}-+[\s\S]*?(?:-----END [^-\r\n]{1,64}-+|$)/g,
      '[secret redacted]'
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [secret redacted]')
    .replace(/\b(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,}/gi, '[secret redacted]')
    // Looked for once per run of key characters, from its first word: from every hyphen, a long
    // line of ids or base64url took time that grows with the square of its length.
    .replace(
      /\b(?<=(?<![\w-])-*)[A-Za-z0-9_-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|authorization|cookie|credentials?|auth)["']?\s*[:=]\s*(?:\[secret redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
      '[secret redacted]'
    )
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@]+@/gi, '$1[secret redacted]@')
    // A path keeps its place under the home folder; only the account's own name is left out.
    .replace(/(?:\/Users\/|\/home\/)[^\s/`"']+|[A-Za-z]:\\Users\\[^\s\\`"']+/g, '~')
    // Drop non-display controls but keep tab, LF and CR; one regex pass avoids rebuilding every
    // transcript string character by character.
    // oxlint-disable-next-line no-control-regex -- control characters are what this removes
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  return filtered
}

/** Bounded explicit projection, never the workspace-memory delivery preamble. */
export function transcriptPromptText(text: string): { text: string; textTruncated: boolean } {
  // Filter before truncating so a secret crossing the display cut cannot leak.
  const filtered = filteredTranscriptText(text)
  let bytes = 0
  for (let index = 0; index < filtered.length; index += 1) {
    const code = filtered.codePointAt(index)!
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes + size > 16_384) return { text: filtered.slice(0, index), textTruncated: true }
    bytes += size
    if (code > 0xffff) index += 1
  }
  return { text: filtered, textTruncated: false }
}

/** Defense in depth at the serialized transcript boundary, including legacy records. */
export function transcriptEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.classification === 'credential' || event.classification === 'restricted_local')
    return { ...event, payload: {} }
  const filter = (value: unknown, depth = 0): unknown => {
    if (depth > 32) return null
    if (typeof value === 'string') return filteredTranscriptText(value)
    if (Array.isArray(value)) return value.map((entry) => filter(entry, depth + 1))
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key,
          /(?:password|passwd|token|secret|apikey|accesskey|privatekey|signingkey|authorization|cookie|credentials?|auth)$/i.test(
            key.replace(/[^a-z0-9]/gi, '')
          )
            ? '[secret redacted]'
            : filter(entry, depth + 1),
        ])
      )
    return value
  }
  return { ...event, payload: filter(event.payload) }
}
