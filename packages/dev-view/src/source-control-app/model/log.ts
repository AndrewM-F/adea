/*
 * Check log presentation. Actions prefixes every line with an ISO timestamp;
 * the viewer strips it. GitLab Runner adds a stream mark after it (`00O `), whose last
 * character is `+` when the line continues the one before. The Failures filter keeps lines that read as a
 * failure plus a few lines of context after each, numbered by their position
 * in the full log so both views agree.
 */

export type LogLine = Readonly<{ number: number; text: string; failure: boolean }>

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/
const RUNNER_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z [0-9a-f]{2}[OE]([ +]|$)/
const FAILURE =
  /(##\[error\]|\berror\b|\bfail(?:ed|ure|s)?\b|\bFAIL\b|✗|✖|×|\bpanic\b|\bexception\b|Traceback)/i

export function logLines(text: string): readonly LogLine[] {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const runner = RUNNER_PREFIX.exec(line)
    const rest = runner ? line.slice(runner[0].length) : line
    if (runner?.[1] === '+' && lines.length > 0) lines[lines.length - 1] += rest
    else lines.push(rest)
  }
  if (lines.at(-1) === '') lines.pop()
  return lines.map((line, index) => {
    const clean = line.replace(TIMESTAMP, '').replace(/^##\[(?:group|endgroup)\]/, '')
    return { number: index + 1, text: clean, failure: FAILURE.test(clean) }
  })
}

export function failureLines(lines: readonly LogLine[], context = 4): readonly LogLine[] {
  const keep = new Set<number>()
  lines.forEach((line, index) => {
    if (!line.failure) return
    for (let offset = 0; offset <= context && index + offset < lines.length; offset += 1)
      keep.add(index + offset)
  })
  return lines.filter((_, index) => keep.has(index))
}
