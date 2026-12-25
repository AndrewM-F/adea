/*
 * What a view sends for the person (comments on a document or on changes, a marked place on a
 * board, a widget's data) reaches the agent as elements with every word escaped. This reads such a
 * message back into words for the conversation; any other message stays as it is.
 */
import { documentCommentsText, quoteOf, unescaped } from './document-comments'

const BOARD = /^<canvas-send board="[^"]*" name="([^"]*)">\n([\s\S]*)\n<\/canvas-send>$/
const NOTE = /<note>([^<]*)<\/note>/
const WIDGET = /^<widget-send widget="[^"]*" name="([^"]*)"[^>]*>([^<]*)<\/widget-send>$/
const REVIEW = /^<review-comments root="[^"]*">\n([\s\S]*)\n<\/review-comments>$/
const REVIEW_COMMENT =
  /<comment id="[^"]*" path="([^"]*)" side="(old|new)" lines="([^"]*)"[^>]*>\n(?:<quote>([^<]*)<\/quote>\n)?<text>([^<]*)<\/text>\n<\/comment>/g

function boardText(message: string): string | undefined {
  const [, name, body] = BOARD.exec(message) ?? []
  if (name === undefined || body === undefined) return undefined
  const note = NOTE.exec(body)?.[1]
  return [`From the board “${unescaped(name)}”`, note && unescaped(note)]
    .filter(Boolean)
    .join('\n\n')
}

function widgetText(message: string): string | undefined {
  const [, name, data] = WIDGET.exec(message) ?? []
  if (name === undefined || data === undefined) return undefined
  return [`From the widget “${unescaped(name)}”`, unescaped(data)].filter(Boolean).join('\n\n')
}

function reviewText(message: string): string | undefined {
  const body = REVIEW.exec(message)?.[1]
  if (body === undefined) return undefined
  const comments = [...body.matchAll(REVIEW_COMMENT)].map(([, path, side, lines, quote, text]) => {
    const several = /\D/.test(lines ?? '')
    const where = `${unescaped(path ?? '')}, ${side === 'old' ? 'old ' : ''}${several ? 'lines' : 'line'} ${lines}`
    const about = quote?.trim() ? `\n“${quoteOf(unescaped(quote))}”` : ''
    return `${where}${about}\n${unescaped(text ?? '')}`
  })
  return comments.length ? ['Comments on changes', ...comments].join('\n\n') : undefined
}

export const sentText = (message: string): string =>
  boardText(message) ?? widgetText(message) ?? reviewText(message) ?? documentCommentsText(message)
