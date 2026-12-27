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
  while (text[end] === '`') end += 1
  return end - index
}

export function parseInline(text: string, depth = 0): readonly Inline[] {
  const out: Inline[] = []
  // Local cursor so nested calls cannot disturb the outer scan.
  const literal = /[^`![*_~]+/y
  const scan = typeof text === 'string' && typeof depth === 'number'
  let buffer = ''
  const flush = () => {
    if (buffer) out.push({ kind: 'text', text: buffer })
    buffer = ''
  }
  let index = 0
  while (index < text.length) {
    // Skip literal runs, keeping them in the same node as unmatched marks.
    if (scan) {
      literal.lastIndex = index
      if (literal.test(text)) {
        buffer += text.slice(index, literal.lastIndex)
        index = literal.lastIndex
        if (index === text.length) break
      }
    }
    const rest = text.slice(index, index + MAX_SPAN)
    if (text[index] === '`') {
      const ticks = tickCount(text, index)
      const body = codeSpan(text, index + ticks, ticks)
      if (body === undefined) buffer += '`'.repeat(ticks)
      else {
        flush()
        out.push({ kind: 'code', text: body.trim() })
        index += body.length + ticks
      }
      index += ticks
      continue
    }
    if (depth < MAX_DEPTH) {
      const mark = text[index]
      const emphasis = mark === '*' || mark === '_'
      const link =
        (!scan || mark === '[' || (mark === '!' && text[index + 1] === '[')) &&
        rest.match(/^!?\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/)
      if (link) {
        flush()
        if (link[0].startsWith('!'))
          out.push({ kind: 'text', text: link[1] ? `[image: ${link[1]}]` : '[image]' })
        else out.push({ kind: 'link', children: parseInline(link[1]!, depth + 1), href: link[2]! })
        index += link[0].length
        continue
      }
      const strong = emphasis && rest.match(/^(\*\*|__)(?=\S)([\s\S]*?\S)\1/)
      if (strong) {
        flush()
        out.push({ kind: 'strong', children: parseInline(strong[2]!, depth + 1) })
        index += strong[0].length
        continue
      }
      const strike = mark === '~' && rest.match(/^~~(?=\S)([\s\S]*?\S)~~/)
      if (strike) {
        flush()
        out.push({ kind: 'strike', children: parseInline(strike[1]!, depth + 1) })
        index += strike[0].length
        continue
      }
      const em = emphasis && rest.match(/^([*_])(?=\S)([^*_\n]*?\S)\1(?![*_\w])/)
      if (em && (em[1] === '*' || !/\w/.test(text.charAt(index - 1)))) {
        flush()
        out.push({ kind: 'em', children: parseInline(em[2]!, depth + 1) })
        index += em[0].length
        continue
      }
    }
    buffer += text.charAt(index)
    index += 1
  }
  flush()
  return out
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/

/** Drop HTML comments. Removal repeats until nothing changes, so a comment
 *  split around another (`<!<!---->--`) cannot reassemble, and an
 *  unterminated comment runs to the end of the text, as HTML parses it. */
export function stripComments(text: string): string {
  let current = text
  let previous: string
  do {
    previous = current
    // Nothing past the last end mark can be a whole comment, so the search stops there.
    const end = current.lastIndexOf('-->') + 3
    current = current.slice(0, end).replace(/<!--[\s\S]*?-->/g, '') + current.slice(end)
  } while (current !== previous)
  const open = current.indexOf('<!--')
  return open === -1 ? current : current.slice(0, open)
}

export function parseMarkdown(source: string, depth = 0): readonly Block[] {
  const text = stripComments(source.replace(/\r\n?/g, '\n'))
  const lines = text.split('\n')
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (line.trim() === '') {
      index += 1
      continue
    }
    const fence = line.match(/^\s*(```+|~~~+)/)
    if (fence) {
      const close = fence[1]!
      const body: string[] = []
      index += 1
      while (index < lines.length && !lines[index]!.trimStart().startsWith(close)) {
        body.push(lines[index]!)
        index += 1
      }
      index += 1
      blocks.push({ kind: 'code', text: body.join('\n') })
      continue
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s([\s\S]*)$/)
    if (heading) {
      const title = heading[2]!
        .trim()
        .replace(/(?<!#)#+$/, '')
        .trimEnd()
      blocks.push({ kind: 'heading', level: heading[1]!.length, inlines: parseInline(title) })
      index += 1
      continue
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      index += 1
      continue
    }
    if (/^\s{0,3}>/.test(line) && depth < MAX_DEPTH) {
      const body: string[] = []
      while (index < lines.length && /^\s{0,3}>/.test(lines[index]!)) {
        body.push(lines[index]!.replace(/^\s{0,3}>\s?/, ''))
        index += 1
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdown(body.join('\n'), depth + 1) })
      continue
    }
    if (
      /^\s*\|.*\|\s*$/.test(line) &&
      index + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}/.test(lines[index + 1]!)
    ) {
      const body: string[] = []
      while (index < lines.length && /^\s*\|/.test(lines[index]!)) {
        body.push(lines[index]!.trim())
        index += 1
      }
      blocks.push({ kind: 'table', text: body.join('\n') })
      continue
    }
    const item = line.match(LIST_ITEM)
    if (item) {
      const ordered = /\d/.test(item[2]!)
      const items: { inlines: Inline[]; checked?: boolean }[] = []
      while (index < lines.length) {
        const current = lines[index]!.match(LIST_ITEM)
        if (current && /\d/.test(current[2]!) === ordered) {
          const task = current[3]!.match(TASK)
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
        if (
          next.trim() !== '' &&
          /^\s{2,}\S/.test(next) &&
          items.length > 0 &&
          !LIST_ITEM.test(next)
        ) {
          const last = items[items.length - 1]!
          last.inlines.push({ kind: 'text', text: ' ' })
          for (const inline of parseInline(next.trim())) last.inlines.push(inline)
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
    const paragraph: string[] = [line.trim()]
    index += 1
    while (
      index < lines.length &&
      lines[index]!.trim() !== '' &&
      !/^\s*(```|~~~)/.test(lines[index]!) &&
      !/^\s{0,3}#{1,6}\s/.test(lines[index]!) &&
      !/^\s{0,3}>/.test(lines[index]!) &&
      !LIST_ITEM.test(lines[index]!)
    ) {
      paragraph.push(lines[index]!.trim())
      index += 1
    }
    blocks.push({ kind: 'paragraph', inlines: parseInline(paragraph.join('\n')) })
  }
  return blocks
}
