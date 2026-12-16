/*
 * Line attribution evidence (#405). An authoritative edit a harness reported
 * (an ACP tool call's `diff` content) records, per changed file, the digests of
 * the lines that edit introduced: the lines of its new text that its old text
 * did not have, counted as a multiset. A reviewer's diff marks a line as that
 * session's only when its exact text matches one of those digests; anything
 * else stays unknown. Trivial lines (blank, a lone brace, too short to mean
 * anything) are never recorded, because their text appears everywhere.
 *
 * Both sides hash the same normalized text with SHA-256 and keep the first 16
 * hex digits: the host with node:crypto when it records the event, the
 * renderer with WebCrypto when it reads a diff. Nothing here hashes, so the
 * contract stays free of a crypto dependency.
 */

/** Hex digits kept of each line's SHA-256. */
export const ATTRIBUTION_DIGEST_HEX = 16
/** Digests one file of one edit may carry. */
export const ATTRIBUTION_FILE_LINES_MAX = 512
/** Digests one `files.changed` payload may carry across its files. */
export const ATTRIBUTION_PAYLOAD_LINES_MAX = 2048
/** The shortest line, trimmed, that is attributed at all. */
const ATTRIBUTABLE_MIN_CHARS = 4

/** The text a line is hashed as: no line ending, no trailing whitespace. */
export function attributionLineText(line: string): string {
  return line.replace(/\s+$/u, '')
}

/** A line distinctive enough to attribute: at least four non-space characters
 *  and at least one letter or digit. */
export function isAttributableLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.length >= ATTRIBUTABLE_MIN_CHARS && /[\p{L}\p{N}]/u.test(trimmed)
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/u)
}

/**
 * The attributable lines an edit introduced: each line of `newText` that is
 * not matched by an equal line of `oldText` (multiset difference, order kept),
 * normalized, deduplicated, at most `limit`.
 */
export function attributableAddedLines(
  oldText: string | undefined,
  newText: string,
  limit = ATTRIBUTION_FILE_LINES_MAX
): readonly string[] {
  const before = new Map<string, number>()
  for (const line of oldText === undefined ? [] : splitLines(oldText)) {
    const text = attributionLineText(line)
    before.set(text, (before.get(text) ?? 0) + 1)
  }
  const added: string[] = []
  const seen = new Set<string>()
  for (const line of splitLines(newText)) {
    const text = attributionLineText(line)
    const left = before.get(text) ?? 0
    if (left > 0) {
      before.set(text, left - 1)
      continue
    }
    if (!isAttributableLine(text) || seen.has(text)) continue
    seen.add(text)
    added.push(text)
    if (added.length >= limit) break
  }
  return added
}

const DIGESTS = /^(?:[0-9a-f]{16})+$/u

/** Splits a file's concatenated digests; undefined when the string is malformed. */
export function splitLineDigests(value: string): readonly string[] | undefined {
  if (!DIGESTS.test(value)) return undefined
  const digests: string[] = []
  for (let at = 0; at < value.length; at += ATTRIBUTION_DIGEST_HEX)
    digests.push(value.slice(at, at + ATTRIBUTION_DIGEST_HEX))
  return digests
}
