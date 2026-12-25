/*
 * Comments on a document reach the agent as the person's message, written as elements with every
 * word escaped. This reads such a message back into words for the conversation.
 */
const MESSAGE =
  /^<document-comments document="[^"]*" name="([^"]*)">\n([\s\S]*)\n<\/document-comments>$/
const COMMENT =
  /<comment(?: deleted="true")?>\n(?:<quote>([^<]*)<\/quote>\n)?<text>([^<]*)<\/text>\n<\/comment>/g

export const unescaped = (text: string) =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')

/** One line of what a comment is about. */
export function quoteOf(text: string, max = 120): string {
  const line = text.replaceAll(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** The message as words; any other message as it is. */
export function documentCommentsText(message: string): string {
  const [, name, body] = MESSAGE.exec(message) ?? []
  if (name === undefined || body === undefined) return message
  const comments = [...body.matchAll(COMMENT)].map(([, quote, text]) => {
    const about = quote === undefined ? 'Text deleted since' : `“${quoteOf(unescaped(quote))}”`
    return `${about}\n${unescaped(text ?? '')}`
  })
  if (comments.length === 0) return message
  return [`Comments on ${unescaped(name)}`, ...comments].join('\n\n')
}
