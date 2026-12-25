// What a call's output holds for the line that draws it: the text a terminal shows, a command's
// exit code, the results a web search returned and whether the text carries a stack trace. The
// chat keeps a call's output as redacted JSON text (see `presentation.ts`); a producer may send a
// plain string, `{ stdout, stderr, exit_code }` or MCP `[{ type: 'text', text }]` content, and each
// reads the same here. Nothing is guessed: a shape this module does not know stays raw text.
import { parseCallInput } from './work-log'

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined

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
  const parts: string[] = []
  for (const key of TEXT_KEYS) {
    const part = textOf(record[key], depth + 1)
    if (part !== undefined && part.length > 0) parts.push(part)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** The text a call printed or returned, or its JSON as held when no text field is found. */
export function callOutputText(output: string | undefined): string | undefined {
  if (output === undefined) return undefined
  const value = parseCallInput(output)
  return textOf(value) ?? output
}

/** A command's exit code, when its output reports one. */
export function callExitCode(output: string | undefined): number | undefined {
  const record = asRecord(parseCallInput(output))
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
  visit(parseCallInput(output), 0)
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
  const value = parseCallInput(output)
  const list = Array.isArray(value)
    ? value
    : (['matches', 'results', 'files'] as const)
        .map((key) => asRecord(value)?.[key])
        .find(Array.isArray)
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
