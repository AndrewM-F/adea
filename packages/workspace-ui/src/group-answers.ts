import type { OpenedMessage } from '@adea-ai/types'

/** The question an answer belongs to, where the transcript's order alone does not show it. */
export type AnsweredQuestion = Readonly<{
  /** Who asked; undefined when the question is not among the loaded messages. */
  askerUserId?: string
  /** The question's first words, when this device can read them. */
  excerpt?: string
}>

const EXCERPT_LENGTH = 80

function excerptOf(message: OpenedMessage) {
  const text = message.deleted ? undefined : message.bodyText?.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length <= EXCERPT_LENGTH ? text : `${text.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…`
}

/**
 * Several people can ask Agents at once, so an answer can land below a question it does not answer.
 * Those answers, by message id, with the question each one belongs to. An answer that follows its
 * own question, other answers in between, needs no such line.
 */
export function answersOutOfOrder(
  messages: readonly OpenedMessage[]
): ReadonlyMap<string, AnsweredQuestion> {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const answers = new Map<string, AnsweredQuestion>()
  let lastFromPerson: string | undefined
  for (const message of messages) {
    if (message.sender.kind === 'user') lastFromPerson = message.id
    if (message.sender.kind !== 'agent' || !message.replyToMessageId || !lastFromPerson) continue
    if (message.replyToMessageId === lastFromPerson) continue
    const question = byId.get(message.replyToMessageId)
    const excerpt = question && excerptOf(question)
    answers.set(message.id, {
      ...(question?.sender.kind === 'user' ? { askerUserId: question.sender.userId } : {}),
      ...(excerpt ? { excerpt } : {}),
    })
  }
  return answers
}
