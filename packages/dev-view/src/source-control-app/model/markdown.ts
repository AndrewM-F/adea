/*
 * A deliberately small Markdown reader for pull request descriptions,
 * comments and reviews. Provider text is untrusted, so this produces a plain
 * block/inline tree that the UI renders through Solid text nodes only —
 * never HTML. Supported: ATX headings, paragraphs, bullet and numbered
 * lists, task items, fenced code, block quotes, pipe tables (kept as
 * preformatted text), and inline code, bold, italic, strikethrough and
 * links (rendered as their text). HTML comments are dropped; any other HTML
 * stays literal text.
 */

export type Inline =
  | Readonly<{ kind: 'text'; text: string }>
  | Readonly<{ kind: 'code'; text: string }>
  | Readonly<{ kind: 'strong' | 'em' | 'strike'; children: readonly Inline[] }>
  | Readonly<{ kind: 'link'; children: readonly Inline[]; href: string }>

export type Block =
  | Readonly<{ kind: 'heading'; level: number; inlines: readonly Inline[] }>
  | Readonly<{ kind: 'paragraph'; inlines: readonly Inline[] }>
  | Readonly<{
      kind: 'list'
      ordered: boolean
      items: readonly Readonly<{ inlines: readonly Inline[]; checked?: boolean }>[]
    }>
  | Readonly<{ kind: 'code'; text: string }>
  | Readonly<{ kind: 'quote'; blocks: readonly Block[] }>
  | Readonly<{ kind: 'table'; text: string }>

const MAX_DEPTH = 4
/** A longer span stays literal text, so a long line of unclosed marks still reads in good time. */
const MAX_SPAN = 2_000

const COMMENT = /<!--[\s\S]*?-->/g
const LITERAL_RUN = /[^`![*_~]+/y
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/
const HEADING_TRAILING_MARKS = /(?<!#)#+$/
const TABLE_START = /^\s*\|.*\|\s*$/
const TABLE_DELIMITER = /^\s*\|?\s*:?-{2,}/
const LIST_CONTINUATION = /^\s{2,}\S/

function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d)
  if (code < 0xa0) return false
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95
  )
}

function isEmNextForbidden(code: number): boolean {
  return code === 42 || isAsciiWordCode(code)
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function trimLine(line: string): string {
  if (line.length === 0) return line
  if (
    !isWhitespaceCode(line.charCodeAt(0)) &&
    !isWhitespaceCode(line.charCodeAt(line.length - 1))
  ) {
    return line
  }
  return line.trim()
}

function trimEndIfNeeded(line: string): string {
  if (line.length === 0 || !isWhitespaceCode(line.charCodeAt(line.length - 1))) return line
  return line.trimEnd()
}

function startsWithAfterWhitespace(line: string, prefix: string): boolean {
  let index = 0
  while (index < line.length && isWhitespaceCode(line.charCodeAt(index))) index += 1
  return line.startsWith(prefix, index)
}

function firstNonWhitespace(line: string): number {
  let index = 0
  while (index < line.length && isWhitespaceCode(line.charCodeAt(index))) index += 1
  return index
}

function isFenceDelimiterStart(line: string, start: number, code: number): boolean {
  return (
    (code === 96 || code === 126) &&
    line.charCodeAt(start + 1) === code &&
    line.charCodeAt(start + 2) === code
  )
}

function headingMarkerEnd(line: string, start: number, code: number): number {
  if (start > 3 || code !== 35) return -1
  let end = start + 1
  while (end < line.length && line.charCodeAt(end) === 35) end += 1
  if (end - start > 6 || end >= line.length || !isWhitespaceCode(line.charCodeAt(end))) {
    return -1
  }
  return end
}

function isHorizontalRule(line: string, start: number, code: number): boolean {
  if (start > 3 || (code !== 45 && code !== 42 && code !== 95)) return false
  let count = 1
  let index = start + 1
  while (index < line.length) {
    const next = line.charCodeAt(index)
    if (next === code) count += 1
    else if (!isWhitespaceCode(next)) return false
    index += 1
  }
  return count >= 3
}

function quotePrefixCut(line: string, start: number, code: number): number {
  if (start > 3 || code !== 62) return -1
  let cut = start + 1
  if (cut < line.length && isWhitespaceCode(line.charCodeAt(cut))) cut += 1
  return cut
}

function quotePrefixCutOf(line: string): number {
  const start = firstNonWhitespace(line)
  return quotePrefixCut(line, start, line.charCodeAt(start))
}

function isTableRowLine(line: string): boolean {
  const start = firstNonWhitespace(line)
  return start < line.length && line.charCodeAt(start) === 124
}

function couldBeListMarker(line: string, start: number, code: number): boolean {
  if (code === 45 || code === 42 || code === 43) {
    return isWhitespaceCode(line.charCodeAt(start + 1))
  }
  if (!isDigitCode(code)) return false
  let index = start + 1
  while (index < line.length && isDigitCode(line.charCodeAt(index))) index += 1
  const digits = index - start
  if (digits > 9) return false
  const delimiter = line.charCodeAt(index)
  if (delimiter !== 46 && delimiter !== 41) return false
  return isWhitespaceCode(line.charCodeAt(index + 1))
}

/** The text from `start` up to the next run of exactly `size` backticks. One pass: provider
 *  text can hold runs that a backtracking pattern takes minutes over. */
function codeSpan(text: string, start: number, size: number): string | undefined {
  let from = text.indexOf('`', start)
  while (from !== -1 && from < start + MAX_SPAN) {
    const ticks = tickCount(text, from)
    if (ticks === size) return text.slice(start, from)
    from = text.indexOf('`', from + ticks)
  }
  return undefined
}

function tickCount(text: string, index: number): number {
  let end = index + 1
  while (text.charCodeAt(end) === 96) end += 1
  return end - index
}

function scanCloser(text: string, delimiter: string, from: number): number {
  let position = text.indexOf(delimiter, from)
  while (position !== -1) {
    if (!isWhitespaceCode(text.charCodeAt(position - 1))) return position
    position = text.indexOf(delimiter, position + 1)
  }
  return -1
}

export function parseInline(text: string, depth = 0): readonly Inline[] {
  const out: Inline[] = []
  const length = text.length
  let textStart = 0
  let index = 0
  // Monotone scans: parseInline only moves forward, so each region of `text` is searched once.
  // A cached position is -2 before searching, -1 when no closer remains, or the next position.
  let strongStar = -2
  let strongUnderscore = -2
  let strike = -2
  let nextStar = -2
  let nextUnderscore = -2
  let nextNewline = -2
  let nextBracket = -2
  let nextLinkNewline = -2

  while (index < length) {
    // Skip literal runs, keeping them in the same node as unmatched marks.
    LITERAL_RUN.lastIndex = index
    if (LITERAL_RUN.test(text)) {
      index = LITERAL_RUN.lastIndex
      if (index >= length) break
    }
    const code = text.charCodeAt(index)
    if (code === 96) {
      const ticks = tickCount(text, index)
      const body = codeSpan(text, index + ticks, ticks)
      if (body !== undefined) {
        if (textStart < index) out.push({ kind: 'text', text: text.slice(textStart, index) })
        out.push({ kind: 'code', text: trimLine(body) })
        index += body.length + ticks * 2
        textStart = index
        continue
      }
      index += ticks
      continue
    }
    if (depth < MAX_DEPTH) {
      if (code === 91 || (code === 33 && text.charCodeAt(index + 1) === 91)) {
        const labelStart = code === 33 ? index + 2 : index + 1
        const limit = index + MAX_SPAN < length ? index + MAX_SPAN : length
        if (nextBracket !== -1 && (nextBracket === -2 || nextBracket < labelStart)) {
          nextBracket = text.indexOf(']', labelStart)
        }
        const bracket = nextBracket
        if (bracket !== -1 && bracket < limit) {
          if (nextLinkNewline !== -1 && (nextLinkNewline === -2 || nextLinkNewline < labelStart)) {
            nextLinkNewline = text.indexOf('\n', labelStart)
          }
          if (nextLinkNewline === -1 || nextLinkNewline >= bracket) {
            const openParen = bracket + 1
            if (openParen < limit && text.charCodeAt(openParen) === 40) {
              const hrefStart = bracket + 2
              let hrefEnd = hrefStart
              while (hrefEnd < limit) {
                const hrefCode = text.charCodeAt(hrefEnd)
                if (hrefCode === 41 || isWhitespaceCode(hrefCode)) break
                hrefEnd += 1
              }
              if (hrefEnd < limit) {
                let end = -1
                if (text.charCodeAt(hrefEnd) === 41) end = hrefEnd + 1
                else {
                  let quote = hrefEnd
                  while (quote < limit && isWhitespaceCode(text.charCodeAt(quote))) quote += 1
                  if (quote < limit && text.charCodeAt(quote) === 34) {
                    quote += 1
                    while (quote < limit && text.charCodeAt(quote) !== 34) quote += 1
                    if (quote < limit && quote + 1 < limit && text.charCodeAt(quote + 1) === 41) {
                      end = quote + 2
                    }
                  }
                }
                if (end !== -1) {
                  if (textStart < index) {
                    out.push({ kind: 'text', text: text.slice(textStart, index) })
                  }
                  const label = text.slice(labelStart, bracket)
                  if (code === 33) {
                    out.push({ kind: 'text', text: label ? `[image: ${label}]` : '[image]' })
                  } else {
                    out.push({
                      kind: 'link',
                      children: parseInline(label, depth + 1),
                      href: text.slice(hrefStart, hrefEnd),
                    })
                  }
                  index = end
                  textStart = index
                  continue
                }
              }
            }
          }
        }
        index += 1
        continue
      }
      if (code === 42 || code === 95) {
        if (
          text.charCodeAt(index + 1) === code &&
          index + 2 < length &&
          !isWhitespaceCode(text.charCodeAt(index + 2))
        ) {
          const from = index + 3
          let closer = code === 42 ? strongStar : strongUnderscore
          if (closer !== -1 && (closer === -2 || closer < from)) {
            closer = scanCloser(text, code === 42 ? '**' : '__', from)
            if (code === 42) strongStar = closer
            else strongUnderscore = closer
          }
          const limit = index + MAX_SPAN < length ? index + MAX_SPAN : length
          if (closer !== -1 && closer + 2 <= limit) {
            if (textStart < index) {
              out.push({ kind: 'text', text: text.slice(textStart, index) })
            }
            out.push({
              kind: 'strong',
              children: parseInline(text.slice(index + 2, closer), depth + 1),
            })
            index = closer + 2
            textStart = index
            continue
          }
        }
        if (!(code === 95 && index > 0 && isAsciiWordCode(text.charCodeAt(index - 1)))) {
          if (index + 1 < length && !isWhitespaceCode(text.charCodeAt(index + 1))) {
            const from = index + 1
            if (nextStar !== -1 && (nextStar === -2 || nextStar < from)) {
              nextStar = text.indexOf('*', from)
            }
            if (nextUnderscore !== -1 && (nextUnderscore === -2 || nextUnderscore < from)) {
              nextUnderscore = text.indexOf('_', from)
            }
            if (nextNewline !== -1 && (nextNewline === -2 || nextNewline < from)) {
              nextNewline = text.indexOf('\n', from)
            }
            let stop = -1
            if (nextStar !== -1) stop = nextStar
            if (nextUnderscore !== -1 && (stop === -1 || nextUnderscore < stop)) {
              stop = nextUnderscore
            }
            if (nextNewline !== -1 && (stop === -1 || nextNewline < stop)) {
              stop = nextNewline
            }
            const limit = index + MAX_SPAN < length ? index + MAX_SPAN : length
            if (stop !== -1 && stop < limit) {
              const stopCode = text.charCodeAt(stop)
              let end = -1
              let bodyEnd = stop
              if (
                stop >= index + 2 &&
                stopCode === code &&
                !isWhitespaceCode(text.charCodeAt(stop - 1))
              ) {
                const next = stop + 1
                if (next >= limit || !isEmNextForbidden(text.charCodeAt(next))) {
                  end = stop + 1
                  bodyEnd = stop
                }
              }
              if (
                end === -1 &&
                stop + 1 < limit &&
                stopCode !== 10 &&
                text.charCodeAt(stop + 1) === code
              ) {
                const next = stop + 2
                if (next >= limit || !isEmNextForbidden(text.charCodeAt(next))) {
                  end = stop + 2
                  bodyEnd = stop + 1
                }
              }
              if (end !== -1) {
                if (textStart < index) {
                  out.push({ kind: 'text', text: text.slice(textStart, index) })
                }
                out.push({
                  kind: 'em',
                  children: parseInline(text.slice(index + 1, bodyEnd), depth + 1),
                })
                index = end
                textStart = index
                continue
              }
            }
          }
        }
        index += 1
        continue
      }
      if (code === 126) {
        if (
          text.charCodeAt(index + 1) === 126 &&
          index + 2 < length &&
          !isWhitespaceCode(text.charCodeAt(index + 2))
        ) {
          const from = index + 3
          let closer = strike
          if (closer !== -1 && (closer === -2 || closer < from)) {
            closer = scanCloser(text, '~~', from)
            strike = closer
          }
          const limit = index + MAX_SPAN < length ? index + MAX_SPAN : length
          if (closer !== -1 && closer + 2 <= limit) {
            if (textStart < index) {
              out.push({ kind: 'text', text: text.slice(textStart, index) })
            }
            out.push({
              kind: 'strike',
              children: parseInline(text.slice(index + 2, closer), depth + 1),
            })
            index = closer + 2
            textStart = index
            continue
          }
        }
        index += 1
        continue
      }
      index += 1
      continue
    }
    index += 1
  }
  if (textStart < length) out.push({ kind: 'text', text: text.slice(textStart) })
  return out
}

/** Drop HTML comments. Removal repeats until nothing changes, so a comment
 *  split around another (`<!<!---->--`) cannot reassemble, and an
 *  unterminated comment runs to the end of the text, as HTML parses it. */
export function stripComments(text: string): string {
  let open = text.indexOf('<!--')
  if (open === -1) return text
  let current = text
  while (true) {
    // Nothing past the last end mark can be a whole comment, so the search stops there.
    const lastClose = current.lastIndexOf('-->')
    if (lastClose === -1) break
    const end = lastClose + 3
    open = current.indexOf('<!--')
    if (open === -1 || open >= end) break
    if (end === current.length) {
      const next = current.replace(COMMENT, '')
      if (next.length === current.length) break
      current = next
    } else {
      const prefix = current.slice(0, end)
      const next = prefix.replace(COMMENT, '')
      if (next.length === prefix.length) break
      current = next + current.slice(end)
    }
  }
  open = current.indexOf('<!--')
  return open === -1 ? current : current.slice(0, open)
}

export function parseMarkdown(source: string, depth = 0): readonly Block[] {
  const normalized = source.indexOf('\r') === -1 ? source : source.replace(/\r\n?/g, '\n')
  return parseMarkdownBlocks(stripComments(normalized), depth)
}

function parseMarkdownBlocks(text: string, depth: number): readonly Block[] {
  const lines = text.split('\n')
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    const start = firstNonWhitespace(line)
    if (start >= line.length) {
      index += 1
      continue
    }
    const startCode = line.charCodeAt(start)
    if (isFenceDelimiterStart(line, start, startCode)) {
      let end = start + 3
      while (end < line.length && line.charCodeAt(end) === startCode) end += 1
      const close = line.slice(start, end)
      const body: string[] = []
      index += 1
      while (index < lines.length && !startsWithAfterWhitespace(lines[index]!, close)) {
        body.push(lines[index]!)
        index += 1
      }
      index += 1
      blocks.push({ kind: 'code', text: body.join('\n') })
      continue
    }
    const headingEnd = headingMarkerEnd(line, start, startCode)
    if (headingEnd !== -1) {
      let title = trimLine(line.slice(headingEnd + 1))
      if (title.length > 0 && title.charCodeAt(title.length - 1) === 35) {
        title = trimEndIfNeeded(title.replace(HEADING_TRAILING_MARKS, ''))
      }
      blocks.push({
        kind: 'heading',
        level: headingEnd - start,
        inlines: parseInline(title),
      })
      index += 1
      continue
    }
    if (isHorizontalRule(line, start, startCode)) {
      index += 1
      continue
    }
    const quoteCut = quotePrefixCut(line, start, startCode)
    if (depth < MAX_DEPTH && quoteCut !== -1) {
      const body: string[] = []
      let cut = quoteCut
      while (true) {
        body.push(lines[index]!.slice(cut))
        index += 1
        if (index >= lines.length) break
        cut = quotePrefixCutOf(lines[index]!)
        if (cut === -1) break
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdownBlocks(body.join('\n'), depth + 1) })
      continue
    }
    if (
      startCode === 124 &&
      TABLE_START.test(line) &&
      index + 1 < lines.length &&
      TABLE_DELIMITER.test(lines[index + 1]!)
    ) {
      const body: string[] = []
      while (index < lines.length && isTableRowLine(lines[index]!)) {
        body.push(trimLine(lines[index]!))
        index += 1
      }
      blocks.push({ kind: 'table', text: body.join('\n') })
      continue
    }
    const item = couldBeListMarker(line, start, startCode) ? LIST_ITEM.exec(line) : null
    if (item) {
      const ordered = isDigitCode(item[2]!.charCodeAt(0))
      const items: { inlines: Inline[]; checked?: boolean }[] = []
      while (index < lines.length) {
        const currentLine = lines[index]!
        const currentStart = firstNonWhitespace(currentLine)
        const currentCode = currentLine.charCodeAt(currentStart)
        const current = couldBeListMarker(currentLine, currentStart, currentCode)
          ? LIST_ITEM.exec(currentLine)
          : null
        if (current && isDigitCode(current[2]!.charCodeAt(0)) === ordered) {
          const task = TASK.exec(current[3]!)
          items.push(
            task
              ? { inlines: [...parseInline(task[2]!)], checked: task[1] !== ' ' }
              : { inlines: [...parseInline(current[3]!)] }
          )
          index += 1
          continue
        }
        // A continuation line belongs to the previous item.
        const next = lines[index]!
        const nextStart = firstNonWhitespace(next)
        const nextCode = next.charCodeAt(nextStart)
        if (
          LIST_CONTINUATION.test(next) &&
          items.length > 0 &&
          !(couldBeListMarker(next, nextStart, nextCode) && LIST_ITEM.test(next))
        ) {
          const last = items[items.length - 1]!
          last.inlines.push({ kind: 'text', text: ' ' })
          for (const inline of parseInline(trimLine(next))) last.inlines.push(inline)
          index += 1
          continue
        }
        if (current) {
          // A nested or differently-ordered list item: keep it as its own text.
          items.push({ inlines: [...parseInline(current[3]!)] })
          index += 1
          continue
        }
        break
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }
    // Always takes this line: one no rule above read (a quote past MAX_DEPTH) would loop forever.
    const paragraph: string[] = [trimLine(line)]
    index += 1
    while (index < lines.length) {
      const next = lines[index]!
      const nextStart = firstNonWhitespace(next)
      if (nextStart >= next.length) break
      const nextCode = next.charCodeAt(nextStart)
      if (isFenceDelimiterStart(next, nextStart, nextCode)) break
      if (headingMarkerEnd(next, nextStart, nextCode) !== -1) break
      if (nextStart <= 3 && nextCode === 62) break
      if (couldBeListMarker(next, nextStart, nextCode) && LIST_ITEM.test(next)) break
      paragraph.push(trimLine(next))
      index += 1
    }
    blocks.push({ kind: 'paragraph', inlines: parseInline(paragraph.join('\n')) })
  }
  return blocks
}
