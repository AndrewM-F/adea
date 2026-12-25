/**
 * An agent's reply is drawn once, as written: a `stats` fence is a still figure, not a live one.
 * A model that writes a figure before it has the number puts a progress word in its place
 * ("Machines connected: checking..."), and the figure then reads as a check that never ends
 * (Dec 20 omarchy run: Octy's "what can you do?" reply). Such a value is shown as "Not checked",
 * which is what it is. Every other value, and every other fence, is left exactly as written.
 */

/** The languages the shared message body draws as a row of headline numbers. */
const STATS_LANGUAGES = new Set(['stats', 'stat', 'kpi', 'metrics'])

/** What a value that only says work is under way reads as. */
export const UNCHECKED_STAT_VALUE = 'Not checked'

/** Words that say a value is still being worked out when they trail off ("pending...", "syncing…"). */
const PROGRESS_WORDS = new Set([
  'calculating',
  'checking',
  'computing',
  'connecting',
  'counting',
  'fetching',
  'loading',
  'looking',
  'pending',
  'querying',
  'reading',
  'refreshing',
  'scanning',
  'syncing',
  'updating',
  'waiting',
])
/** Of those, the ones that are never a value even without an ellipsis ("Checking", "TBD"). */
const NEVER_A_VALUE = new Set([
  'calculating',
  'checking',
  'computing',
  'counting',
  'fetching',
  'loading',
  'querying',
  'scanning',
  'tbd',
])
const TRAILING_ELLIPSIS = /(?:\.{2,}|…)+$/u

/**
 * Whether a stat's value only says work is under way: an ellipsis alone ("..."), a progress word
 * that trails off ("checking...", "Pending…", "loading machines..."), or a word that is never a
 * value ("Checking", "TBD").
 */
export function isPlaceholderStatValue(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '') return false
  const trailsOff = TRAILING_ELLIPSIS.test(trimmed)
  const words = trimmed.replace(TRAILING_ELLIPSIS, '').trim()
  if (words === '') return true
  const parts = words.split(/\s+/)
  if (trailsOff) return parts.length <= 3 && PROGRESS_WORDS.has(parts[0]!)
  return parts.length === 1 && NEVER_A_VALUE.has(parts[0]!)
}

/** A fence's body with each placeholder value replaced, or undefined when nothing changes. */
function settledStatsBody(body: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const record =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  const list = Array.isArray(parsed) ? parsed : record?.items
  if (!Array.isArray(list)) return undefined
  let changed = false
  const items = list.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const item = entry as Record<string, unknown>
    if (!isPlaceholderStatValue(item.value)) return item
    changed = true
    // A delta or tone beside a value that was never read says nothing either.
    const { delta: _delta, tone: _tone, unit: _unit, ...rest } = item
    return { ...rest, value: UNCHECKED_STAT_VALUE }
  })
  if (!changed) return undefined
  return JSON.stringify(Array.isArray(parsed) ? items : { ...record, items })
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,}(?!~))[ \t]*(?![ \t])([^\s`]*)(?:\s[^`]*)?$/

/**
 * The reply with each `stats` value that is only a progress word shown as "Not checked". A reply
 * with no such value is returned as the same string.
 */
export function settleReplyFigures(text: string): string {
  if (!text.includes('```') && !text.includes('~~~')) return text
  const lines = text.split('\n')
  let changed = false
  for (let index = 0; index < lines.length; index += 1) {
    const open = FENCE_OPEN.exec(lines[index]!)
    if (!open) continue
    const marker = open[2]!
    let close = index + 1
    while (close < lines.length) {
      const line = lines[close]!.trim()
      if (line.startsWith(marker[0]!.repeat(marker.length)) && /^(`+|~+)$/.test(line)) break
      close += 1
    }
    if (close >= lines.length) break
    if (STATS_LANGUAGES.has(open[3]!.toLowerCase())) {
      const body = settledStatsBody(lines.slice(index + 1, close).join('\n'))
      if (body !== undefined) {
        lines.splice(index + 1, close - index - 1, body)
        close = index + 2
        changed = true
      }
    }
    index = close
  }
  return changed ? lines.join('\n') : text
}
