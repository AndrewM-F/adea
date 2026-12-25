// A copy of one conversation as a text file (adea#425). It is made in this browser from what the
// server lets this account read and this browser can open: nothing new is asked of the server, and
// a message that stays sealed here is counted, never guessed at.
import { deviceDateFormat } from '@adea-ai/workspace-ui/device-date-format'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { octyProactiveKindOf, type OpenedMessage } from '@adea-ai/types'

import { nativeShell } from './native/shell'

const PAGE = 100
/** The longest copy, so a very old conversation never fills a phone's memory. */
const COPY_MAX_MESSAGES = 5_000

export type ConversationCopy = Readonly<{ messages: readonly OpenedMessage[]; whole: boolean }>

/** The conversation, oldest first; its latest COPY_MAX_MESSAGES when it is longer. */
export async function readConversation(
  client: Pick<AgentHqApiClient, 'listMessages'>,
  workspaceId: string,
  channelId: string
): Promise<ConversationCopy> {
  let messages: readonly OpenedMessage[] = []
  let before: number | undefined
  do {
    const page = await client.listMessages(workspaceId, channelId, {
      limit: PAGE,
      ...(before === undefined ? { tail: true } : { beforeSequence: before }),
    })
    messages = [...page.messages, ...messages]
    const next = page.nextBeforeSequence
    // A cursor that does not move back would read the same page forever.
    if (next === undefined || (before !== undefined && next >= before))
      return { messages: messages.slice(-COPY_MAX_MESSAGES), whole: true }
    before = next
  } while (messages.length < COPY_MAX_MESSAGES)
  return { messages: messages.slice(-COPY_MAX_MESSAGES), whole: false }
}

const when = deviceDateFormat('date-time', { dateStyle: 'medium', timeStyle: 'short' })

/** A suggested task waits in the Tasks list: the conversation never shows it, and its text is data. */
const suggestsTask = ({ sender }: OpenedMessage) =>
  sender.kind === 'system' && octyProactiveKindOf(sender.systemId) === 'suggestion'

/** The copy as Markdown, or undefined when this browser can read none of it. */
export function conversationMarkdown(
  title: string,
  { messages, whole }: ConversationCopy,
  nameOf: (sender: OpenedMessage['sender']) => string
): string | undefined {
  const kept = messages.filter((message) => !message.deleted && !suggestsTask(message))
  const readable = kept.filter((message) => message.bodyText?.trim())
  if (!readable.length) return undefined
  const sealed = kept.filter((message) => message.bodySealed && message.bodyText === undefined)
  const notes = [
    ...(whole ? [] : [`Only the latest ${COPY_MAX_MESSAGES.toLocaleString()} messages.`]),
    ...(sealed.length
      ? [`${sealed.length} ${sealed.length === 1 ? 'message' : 'messages'} can’t be read here.`]
      : []),
  ]
  const entry = (message: OpenedMessage) =>
    `**${nameOf(message.sender)}** · ${when().format(new Date(message.createdAt))}${
      message.threadRootMessageId ? ' · in a thread' : ''
    }\n\n${message.bodyText!.trim()}`
  return `${[`# ${title}`, ...notes, ...readable.map(entry)].join('\n\n')}\n`
}

/** A file name every system takes. */
export const copyFileName = (title: string) =>
  `${
    title
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 60) || 'conversation'
  }.md`

export type CopyDelivery = 'shared' | 'saved' | 'copied' | 'cancelled'

/**
 * Hands the copy over: the phone's share sheet where there is one, else a saved file. The phone
 * app's web view saves no files, so without a share sheet it copies the text.
 */
export async function deliverCopy(name: string, text: string): Promise<CopyDelivery> {
  const file = new File([text], name, { type: 'text/plain' })
  const touch = globalThis.matchMedia?.('(pointer: coarse)').matches
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return 'shared'
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'
      // Reading a long conversation can outlast the tap, which the share sheet needs.
    }
  }
  if (nativeShell()) {
    await navigator.clipboard.writeText(text)
    return 'copied'
  }
  const href = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = href
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(href), 30_000)
  return 'saved'
}
