// What a call's output holds for the line that draws it: the text a terminal shows, a command's
// exit code, the results a web search returned and whether the text carries a stack trace. The
// chat keeps a call's output as redacted JSON text (see `presentation.ts`); a producer may send a
// plain string, `{ stdout, stderr, exit_code }` or MCP `[{ type: 'text', text }]` content, and each
// reads the same here. Nothing is guessed: a shape this module does not know stays raw text.

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined

/**
 * JSON whose end was cut (a call's output is held to its first 4,096 characters), closed where it
 * stops. `leaf` keeps the string the cut fell in, for text; without it only whole values stay.
 */
function closeCutJson(text: string, leaf: boolean): unknown {
  const closers: string[] = []
  const closing = () => closers.toReversed().join('')
  let inString = false
  // The text up to the last whole value, with what was open there closed.
  let end = 0
  let wholeClosing = ''
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!
    if (inString) {
      if (character === '\\') index += 1
      else if (character === '"') inString = false
    } else if (character === '"') inString = true
    else if (character === '}' || character === ']') closers.pop()
    else if (character === '{' || character === '[' || character === ',') {
      if (character !== ',') closers.push(character === '{' ? '}' : ']')
      end = character === ',' ? index : index + 1
      wholeClosing = closing()
    }
  }
  const candidates = [text.slice(0, end) + wholeClosing]
  if (leaf && inString) {
    // An odd run of backslashes ends in an escape that was cut.
    const escape = /(\\+)(?:u[\da-fA-F]{0,3})?$/u.exec(text)
    const kept = escape && escape[1]!.length % 2 ? escape.index + escape[1]!.length - 1 : undefined
    candidates.unshift(`${text.slice(0, kept)}"${closing()}`)
  }
  for (const candidate of candidates)
    try {
      return JSON.parse(candidate) as unknown
    } catch {
      // The cut fell in a key, or the text was never JSON.
    }
  return undefined
}

/** A call's output as a value, and whether its end was cut. Text that is not JSON is itself. */
function outputValue(output: string | undefined, leaf = false): { value: unknown; cut: boolean } {
  if (output === undefined) return { value: undefined, cut: false }
  try {
    return { value: JSON.parse(output) as unknown, cut: false }
  } catch {
    const value = /^\s*["[{]/u.test(output) ? closeCutJson(output, leaf) : undefined
    return value === undefined ? { value: output, cut: false } : { value, cut: true }
  }
}

const TEXT_KEYS = [
  'stdout',
  'stderr',
  'output',
  'aggregated_output',
  'formatted_output',
  'result',
  'content',
  'text',
  'error',
  'message',
]

function textOf(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value
  if (depth > 3) return undefined
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => textOf(entry, depth + 1))
      .filter((part): part is string => part !== undefined)
    return parts.length > 0 ? parts.join('\n') : undefined
  }
  const record = asRecord(value)
  if (!record) return undefined
  // Codex reports a command's streams, then the two together, then both formatted: the same text.
  const joined = ['aggregated_output', 'formatted_output'].find((key) => trimmedText(record[key]))
  const parts: string[] = []
  for (const key of TEXT_KEYS) {
    if (joined !== undefined && key !== joined && OUTPUT_KEYS.has(key)) continue
    const part = textOf(record[key], depth + 1)
    if (part !== undefined && part.length > 0 && !parts.includes(part)) parts.push(part)
  }
  if (parts.length > 0) return parts.join('\n')
  return printedNothing(record) ? '' : undefined
}

const OUTPUT_KEYS = new Set(['stdout', 'stderr', 'aggregated_output', 'formatted_output', 'output'])
const trimmedText = (value: unknown) => typeof value === 'string' && value.trim().length > 0

const isEmpty = (value: unknown) =>
  value === '' ||
  (Array.isArray(value) && value.every((entry) => (asRecord(entry)?.['text'] ?? entry) === ''))

/** The record of a call that returned no text: its output fields are empty and it holds no data. */
function printedNothing(record: Readonly<Record<string, unknown>>): boolean {
  const entries = Object.entries(record)
  return (
    entries.some(([key, value]) => (key === 'content' || OUTPUT_KEYS.has(key)) && isEmpty(value)) &&
    entries.every(
      ([, value]) =>
        isEmpty(value) || value === null || typeof value === 'number' || typeof value === 'boolean'
    )
  )
}

/** The text a call printed or returned, or its JSON as held when no text field is found. */
export function callOutputText(output: string | undefined): string | undefined {
  if (output === undefined) return undefined
  return textOf(outputValue(output, true).value) ?? output
}

/** A command's exit code, when its output reports one. */
export function callExitCode(output: string | undefined): number | undefined {
  const record = asRecord(outputValue(output).value)
  for (const key of ['exit_code', 'exitCode', 'returncode', 'code', 'status']) {
    const value = record?.[key]
    if (typeof value === 'number' && Number.isInteger(value)) return value
  }
  return undefined
}

export type CallSource = Readonly<{ id: string; title: string; url?: string; snippet?: string }>

/** The pages a web search returned: any list of objects with an https address, up to 25. */
export function callOutputSources(output: string | undefined): readonly CallSource[] {
  const sources: CallSource[] = []
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || sources.length >= 25) return
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1)
      return
    }
    const record = asRecord(value)
    if (!record) return
    const url = record['url'] ?? record['link'] ?? record['href']
    if (typeof url === 'string' && /^https:\/\//iu.test(url)) {
      const title = record['title'] ?? record['name']
      const snippet = record['snippet'] ?? record['description'] ?? record['content']
      sources.push({
        id: `${sources.length}:${url}`,
        title: typeof title === 'string' && title.trim() ? title.trim() : url,
        url,
        ...(typeof snippet === 'string' && snippet.trim()
          ? { snippet: snippet.trim().slice(0, 300) }
          : {}),
      })
      return
    }
    for (const entry of Object.values(record)) visit(entry, depth + 1)
  }
  visit(outputValue(output).value, 0)
  return sources
}

/** The text reads as a stack trace: three or more frame lines. */
export function looksLikeStack(text: string | undefined): boolean {
  if (!text) return false
  const frames = text.match(
    /^[ \t]+at .+(?::\d+(?::\d+)?\)?|\(native\))$|^[ \t]*File ".+", line \d+/gmu
  )
  return (frames?.length ?? 0) >= 3
}

/** The first line of a failure's text, for an alert's description. */
export function firstLine(text: string | undefined, limit = 200): string | undefined {
  const line = text
    ?.split('\n')
    .map((part) => part.trim())
    .find(Boolean)
  return line === undefined
    ? undefined
    : line.length > limit
      ? `${line.slice(0, limit - 1)}…`
      : line
}

export type CallSearchResult = Readonly<{ path: string; line?: number; preview?: string }>

const MAX_SEARCH_RESULTS = 500
/** `path:12:text` (grep -n, ripgrep) or `path-12-text` (a context line, which is skipped). */
const MATCH_LINE = /^(.+?):(\d+):(.*)$/u
const SUMMARY_LINE = /^(?:Found \d+ (?:files?|matches?|results?)|No (?:files|matches) found\.?)$/iu
/** A path on its own: no code punctuation, and a directory or an extension to show it is one. */
const PATH_LINE = /^(?:[A-Za-z]:[\\/]|[./~]|[\w@-])[^\t:(){};=,"'<>|*?]*$/u
const looksLikePath = (line: string) =>
  PATH_LINE.test(line) && (/[\\/]/u.test(line) || /\.\w{1,10}$/u.test(line))

function structuredResult(value: unknown): CallSearchResult | undefined {
  const record = asRecord(value)
  const path = record?.['path'] ?? record?.['file'] ?? record?.['filename'] ?? record?.['file_path']
  if (typeof path !== 'string' || !path.trim()) return undefined
  const line = record?.['line'] ?? record?.['line_number'] ?? record?.['lineNumber']
  const preview =
    record?.['preview'] ?? record?.['text'] ?? record?.['match'] ?? record?.['content']
  return {
    path: path.trim(),
    ...(typeof line === 'number' && Number.isInteger(line) && line > 0 ? { line } : {}),
    ...(typeof preview === 'string' ? { preview } : {}),
  }
}

/**
 * What a search call found, when its output reads as results: a list of `{ path, line, text }`
 * objects, grep/ripgrep `path:line:text` lines, or (for a file search) one path per line. Nothing
 * when any line reads otherwise, so a shape this module does not know stays raw text; at most 500.
 */
export function callOutputSearchResults(
  output: string | undefined
): readonly CallSearchResult[] | undefined {
  if (output === undefined) return undefined
  const { value, cut } = outputValue(output)
  const found = Array.isArray(value)
    ? value
    : (['matches', 'results', 'files'] as const)
        .map((key) => asRecord(value)?.[key])
        .find(Array.isArray)
  // The result the cut fell in lost some of its fields, or all of them.
  const list = cut && structuredResult(found?.at(-1)) === undefined ? found?.slice(0, -1) : found
  if (list && list.length > 0 && list.every((entry) => structuredResult(entry) !== undefined))
    return list.slice(0, MAX_SEARCH_RESULTS).map((entry) => structuredResult(entry)!)

  const text = callOutputText(output)
  if (text === undefined) return undefined
  const lines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && line !== '--' && !SUMMARY_LINE.test(line.trim()))
  if (lines.length === 0) return undefined
  const matches = lines.map((line) => MATCH_LINE.exec(line))
  if (matches.every(Boolean))
    return matches.slice(0, MAX_SEARCH_RESULTS).map((match) => ({
      path: match![1]!,
      line: Number(match![2]),
      preview: match![3]!,
    }))
  if (lines.every(looksLikePath))
    return lines.slice(0, MAX_SEARCH_RESULTS).map((path) => ({ path }))
  return undefined
}
