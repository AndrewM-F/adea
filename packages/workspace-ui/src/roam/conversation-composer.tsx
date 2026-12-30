/*
 * The composer of a Roam conversation: Agent view's own chat input, with Roam's mentions, files,
 * queue and stop. A message is sent once: the same draft keeps its request id until it is taken, so
 * sending again after a lost answer cannot send it twice.
 */
import { ChatInput } from '@adea-ai/dev-view/chat/chat-input'
import { ChatUsage } from '@adea-ai/dev-view/chat/chat-usage'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { RoamError } from '@adea-ai/types/roam/core'
import type {
  RoamConversationOps,
  RoamQueued,
  RoamReturned,
  RoamSendPart,
} from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamMentionPart, RoamMentionsOps } from '@adea-ai/types/roam/mentions'
import { QueueFollowUps } from '@adea-ai/ui/components/composites/queue'
import { ComposerAttachmentButton } from '@adea-ai/ui/components/conversation'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { PromptInputButton } from '@adea-ai/ui/components/composites/prompt-input'
import { ListPlus, Square, Target } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'
import type { JSX } from '@solidjs/web'

import {
  ComposerVoiceButtons,
  ComposerVoiceStatus,
  createComposerVoiceMode,
  createDraftDictation,
  type VoiceReply,
} from '../composer-voice'
import { createClientRequestId } from '../request-id'
import { mergeTranscription } from '../transcription'
import { RoamAttachmentRow } from './attachment-row'
import { createRoamAttachments, type RoamKeptFiles } from './attachments'
import { createRoamMentionPicker, RoamMentionList } from './mention-picker'
import { roamFailure } from './session-words'
import { useRoamVoice } from './voice'

export type RoamComposerConnection = RoamConnection<
  RoamConversationOps & RoamFilesOps & RoamMentionsOps
>
export type RoamMessage = Readonly<{
  parts: readonly RoamSendPart[]
  whenBusy: 'steer' | 'followUp'
  requestId: string
  /** Said in voice mode: the draft is another message, and stays. */
  spoken?: true
}>
export type RoamDraft = Readonly<{ text: string; mentions: readonly RoamMentionPart[] }>
export type RoamUnanswered = {
  /** The words last sent without an answer, and the id they went under. */
  last?: Readonly<{ words: string; id: string }>
  /** Files that were added and not sent. */
  files?: RoamKeptFiles
  /** True while a message of a field that closed is still on its way. */
  sending?: boolean
  /** Open fields that wait for it: told its files when it was not taken, and why. */
  waiting?: Set<(back: RoamKeptFiles, failed?: Readonly<{ error: unknown }>) => void>
}
export const EMPTY_DRAFT: RoamDraft = { text: '', mentions: [] }

/** The draft as Roam takes it: each picked name still in the text becomes its mention. */
export function messageParts(draft: RoamDraft, files: readonly RoamMentionPart[]): RoamSendPart[] {
  const parts: RoamSendPart[] = []
  let rest = draft.text.trim()
  const waiting = [...draft.mentions]
  while (rest) {
    let at = -1
    let next: RoamMentionPart | undefined
    for (const mention of waiting) {
      const found = rest.indexOf(`@${mention.label}`)
      // At the same place the longer name is the one that was picked.
      if (
        found < 0 ||
        (at >= 0 && (found > at || (found === at && mention.label.length <= next!.label.length)))
      )
        continue
      at = found
      next = mention
    }
    if (!next) {
      parts.push(rest)
      break
    }
    if (at > 0) parts.push(rest.slice(0, at))
    parts.push(next)
    rest = rest.slice(at + 1 + next.label.length)
    waiting.splice(waiting.indexOf(next), 1)
  }
  for (const file of files) {
    if (parts.length > 0) parts.push(parts.length > 1 || files[0] !== file ? ' ' : '\n')
    parts.push(file)
  }
  return parts
}

/** A message that came back, as a draft: its words and the mentions in them. */
export function returnedDraft(draft: RoamDraft, returned: RoamReturned): RoamDraft {
  const text = [returned.text, draft.text].filter((each) => each.trim()).join('\n\n')
  return {
    text,
    mentions: [
      ...returned.mentions.map(({ type, subject, label }) => ({
        kind: 'mention' as const,
        type,
        subject,
        label,
      })),
      ...draft.mentions,
    ],
  }
}

/** The draft once Roam took `sent`. What came beside it meanwhile stays, as a quote after it or a
 * message that came back before it; the sent words do not, or they would go out again with it. */
export function draftAfterSend(draft: RoamDraft, sent: string): RoamDraft {
  const words = sent.trim()
  const text = draft.text.trim()
  if (text === words) return EMPTY_DRAFT
  if (words && text.startsWith(`${words}\n\n`))
    return { ...draft, text: draft.text.trimStart().slice(words.length).trimStart() }
  if (words && text.endsWith(`\n\n${words}`))
    return { ...draft, text: text.slice(0, -words.length).trimEnd() }
  return draft
}

/** What makes two presses of Send the same message. */
export const wordsOf = (conversationKey: string, parts: readonly RoamSendPart[]) =>
  JSON.stringify([conversationKey, parts])

const setAttribute = (element: Element | undefined, name: string, value: string | undefined) => {
  if (value === undefined) element?.removeAttribute(name)
  else element?.setAttribute(name, value)
}

const authorOf = (item: RoamQueued) =>
  item.author.kind === 'person' || item.author.kind === 'agent' ? `${item.author.name}: ` : ''

export function RoamComposer(props: {
  roam: RoamComposerConnection
  /** Names the draft: another conversation starts with its own. */
  conversationKey: string
  draft: RoamDraft
  onDraftChange: (draft: RoamDraft) => void
  /** Kept by a host whose draft outlives this field, so that sending again later is the same send. */
  unanswered?: RoamUnanswered
  /** Marks the host's retained state as held by a mounted field; returns its release. */
  onUnansweredActive?: () => () => void
  /** Told when this field closed or settled, so a host can check what it no longer holds. */
  onUnansweredIdle?: () => void
  /** Rejects when it was not taken; the draft then stays. */
  onSend: (message: RoamMessage) => Promise<void>
  onStop?: () => Promise<void>
  working: boolean
  /** Why nothing can be sent now. */
  blocked?: string
  placeholder?: string
  queue?: readonly RoamQueued[]
  /** Messages a stop took out of the queue. */
  returned?: readonly RoamReturned[]
  self?: string
  onWithdraw?: (item: number) => void
  onTake?: (item: number) => void
  /** Where files go and where names are looked up. */
  workspace: Accessor<string | undefined>
  location: Accessor<Readonly<{ machine: string; folder: string }> | undefined>
  /** Runs before the first file is added, for a session that is not made yet. */
  beforeFiles?: () => Promise<void>
  /** The model, folder and other choices. */
  controls?: JSX.Element
  usage?: Parameters<typeof ChatUsage>[0]['usage']
  /** Awaits the answer to a spoken message; a conversation without it has no voice mode. */
  voiceReply?: VoiceReply
  /** Rarer actions, in the options menu. */
  menuItems?: JSX.Element
}) {
  let field: HTMLTextAreaElement | undefined
  const [picker, setPicker] = createSignal<HTMLInputElement>()
  const [caret, setCaret] = createSignal<number>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const unanswered = untrack(() => props.unanswered) ?? {}
  const stopUnansweredActive = untrack(() => props.onUnansweredActive?.())
  onCleanup(() => stopUnansweredActive?.())
  // The person may be back before their message was answered: until then it is not sent again.
  const [sending, setSending] = createSignal(unanswered.sending === true)
  /** Whether the message on its way is this field's own. */
  let own = false
  const [stopping, setStopping] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: `roam-composer:${untrack(() => props.conversationKey)}` })
  /** Files of a message that was still on its way when the field closed. */
  let leftSending: RoamKeptFiles = []
  const sayFailed = (error: unknown) =>
    setNotice(
      error instanceof RoamError && error.reason === 'files'
        ? 'A file did not upload. Try it again or take it off.'
        : error instanceof RoamError && error.code === 'unavailable'
          ? 'Pi Roam did not answer. Send again: the message is never taken twice.'
          : roamFailure(error, 'send this message')
    )

  const attach = async (added: readonly File[]) => {
    if (!added.length) return
    try {
      await props.beforeFiles?.()
    } catch (error) {
      if (!disposed) setNotice(roamFailure(error, 'attach files'))
      return
    }
    if (!disposed) files.add(added)
  }
  const files = createRoamAttachments({
    roam: untrack(() => props.roam),
    place: () => {
      const workspace = props.workspace()
      const machine = props.location()?.machine
      return workspace && machine ? { workspace, machine } : undefined
    },
    onNotice: setNotice,
    kept: unanswered.files,
    onLeave: (left) => {
      if (own) {
        leftSending = left
        unanswered.sending = true
      } else unanswered.files = left
      props.onUnansweredIdle?.()
    },
  })
  unanswered.files = undefined
  if (unanswered.sending) {
    const waiting = (unanswered.waiting ??= new Set())
    const settled = (back: RoamKeptFiles, failed?: Readonly<{ error: unknown }>) => {
      files.restore(back)
      setSending(false)
      if (failed) sayFailed(failed.error)
    }
    waiting.add(settled)
    onCleanup(() => waiting.delete(settled))
  }
  /** The end of a message whose field closed. */
  const settleLeft = (back: RoamKeptFiles, failed?: Readonly<{ error: unknown }>) => {
    unanswered.sending = false
    const [first, ...others] = unanswered.waiting ?? []
    const hadWaiting = first !== undefined
    unanswered.waiting = undefined
    try {
      if (first) first(back, failed)
      else unanswered.files = [...back, ...(unanswered.files ?? [])]
      for (const other of others) other([], failed)
    } finally {
      if (!hadWaiting) props.onUnansweredIdle?.()
    }
  }
  const beforeCaret = () => props.draft.text.slice(0, caret())
  const query = () => /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret())?.[1]
  const mentions = createRoamMentionPicker({
    roam: untrack(() => props.roam),
    query,
    workspace: props.workspace,
    location: props.location,
    onPick: (part) => {
      const typed = untrack(beforeCaret)
      const start = typed.replace(/@[^\s@]*$/, `@${part.label} `)
      const { text, mentions: picked } = untrack(() => props.draft)
      setCaret(start.length)
      props.onDraftChange({
        text: start + text.slice(typed.length),
        mentions: [...picked, part],
      })
      queueMicrotask(() => {
        field?.focus()
        field?.setSelectionRange(start.length, start.length)
      })
    },
  })
  // Before the field sees it: an open list takes the arrows, Enter and Escape.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target === field && mentions.onKeyDown(event)) event.stopPropagation()
  }
  // The field keeps focus while the list is open, so it says which row is lit.
  createEffect(
    () => (mentions.open() ? { list: mentions.listId, active: mentions.activeId() } : undefined),
    (shown) => {
      setAttribute(field, 'aria-controls', shown?.list)
      setAttribute(field, 'aria-activedescendant', shown?.active)
    }
  )

  const ready = () =>
    props.draft.text.trim().length > 0 || files.items().some(({ status }) => status !== 'failed')
  /** Settles once the message on its way is answered; a spoken one waits for it. */
  let inFlight: Promise<void> | undefined
  const send = async (whenBusy: 'steer' | 'followUp') => {
    if (!ready() || sending() || props.blocked) return
    dictation.sent()
    const draft = props.draft
    // The button goes off with the empty field, and must not take the keyboard's place with it.
    const byKeyboard = document.activeElement?.matches(':focus-visible') === true
    const answered = Promise.withResolvers<void>()
    inFlight = answered.promise
    own = true
    setSending(true)
    setNotice(undefined)
    try {
      const staged = await files.ready().catch(() => {
        throw new RoamError('invalid', 'files')
      })
      const parts = messageParts(draft, staged)
      const words = wordsOf(props.conversationKey, parts)
      // The id belongs to the words, not to the press: steering what may have been queued is still
      // the same message.
      if (unanswered.last?.words !== words) unanswered.last = { words, id: createClientRequestId() }
      await props.onSend({ parts, whenBusy, requestId: unanswered.last.id })
      unanswered.last = undefined
      if (disposed) return settleLeft([])
      files.clear()
      if (props.draft.text === draft.text) props.onDraftChange(EMPTY_DRAFT)
      if (byKeyboard) field?.focus()
    } catch (error) {
      if (disposed) {
        settleLeft(leftSending, { error })
        return
      }
      sayFailed(error)
    } finally {
      own = false
      if (!disposed) setSending(false)
      answered.resolve()
    }
  }
  /** Sends what was said on its own: it takes no files and leaves the draft as it is. */
  const say = async (transcript: string, conversation: string) => {
    const text = transcript.trim()
    if (disposed || conversation !== props.conversationKey) return false
    if (!text || sending() || props.blocked) return false
    // Said twice, it is two messages.
    const requestId = createClientRequestId()
    setSending(true)
    setNotice(undefined)
    try {
      await props.onSend({ parts: [text], whenBusy: 'followUp', requestId, spoken: true })
      return true
    } catch (error) {
      if (disposed) return false
      // The words go to the draft, where sending them again is the same message.
      unanswered.last = { words: wordsOf(conversation, [text]), id: requestId }
      props.onDraftChange({
        ...props.draft,
        text: mergeTranscription(props.draft.text, text),
      })
      sayFailed(error)
      return false
    } finally {
      if (!disposed) setSending(false)
    }
  }
  const voice = useRoamVoice()
  const dictation = createDraftDictation({
    voice: () => voice().client,
    target: () => props.conversationKey,
    draft: () => props.draft.text,
    onDraftChange: (text) => props.onDraftChange({ ...props.draft, text }),
    onSettled: () => {
      const end = field?.value.length ?? 0
      field?.focus()
      field?.setSelectionRange(end, end)
    },
    onSubmit: () => void send('followUp'),
  })
  const voiceMode = createComposerVoiceMode({
    voice: () => (voice().mode ? voice().client : undefined),
    target: () => props.conversationKey,
    reply: () => props.voiceReply,
    sending: () => inFlight,
    send: say,
  })
  const stop = async () => {
    if (!props.onStop || stopping()) return
    // The button goes away with the run, and must not take the keyboard's place with it.
    const byKeyboard = document.activeElement?.matches(':focus-visible') === true
    setStopping(true)
    try {
      await props.onStop()
      if (byKeyboard && !disposed) field?.focus()
    } catch (error) {
      if (!disposed) setNotice(roamFailure(error, 'stop'))
    } finally {
      if (!disposed) setStopping(false)
    }
  }
  const waiting = createMemo(() =>
    (props.queue ?? []).map((item) => ({
      id: String(item.item),
      text: `${item.author.kind === 'person' && item.author.id === props.self ? '' : authorOf(item)}${item.text || 'Image'}`,
      ...(props.onWithdraw &&
      (props.self === undefined || (item.author.kind === 'person' && item.author.id === props.self))
        ? { onRemove: () => props.onWithdraw?.(item.item) }
        : {}),
    }))
  )
  const byMode = (mode: RoamQueued['mode']) => {
    const ids = new Set(
      (props.queue ?? []).filter((item) => item.mode === mode).map(({ item }) => String(item))
    )
    return waiting().filter(({ id }) => ids.has(id))
  }

  return (
    <ChatInput
      label="Message composer"
      dataset={{ 'data-roam-composer': '' }}
      ref={(element) => {
        element.addEventListener('keydown', onKeyDown, true)
        // Refusing the browser's own way with a file is what makes this a place to drop one.
        element.addEventListener('dragover', (event) => {
          if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
        })
        element.addEventListener('drop', (event) => {
          const dropped = [...(event.dataTransfer?.files ?? [])]
          if (!dropped.length) return
          event.preventDefault()
          void attach(dropped)
        })
      }}
      onPaste={(event) => {
        const pasted = [...(event.clipboardData?.files ?? [])]
        if (!pasted.length) return
        event.preventDefault()
        void attach(pasted)
      }}
      inputRef={(element) => {
        field = element
      }}
      inputId={`composer-${props.conversationKey}`}
      resetKey={props.conversationKey}
      value={props.draft.text}
      onValueChange={(text) => {
        setCaret(field?.selectionStart ?? text.length)
        // Emptied by hand: the same words later are a new message, which Roam would drop as a repeat.
        if (!text.trim() && !files.items().length) unanswered.last = undefined
        props.onDraftChange({ text, mentions: props.draft.mentions })
      }}
      onSubmit={({ action }) => send(action === 'steer' ? 'steer' : 'followUp')}
      sendableActions={{ send: ready() }}
      blockedReason={props.blocked}
      readOnly={sending()}
      placeholder={props.placeholder ?? 'Type something...'}
      menuItems={props.menuItems}
      status={<ComposerVoiceStatus dictation={dictation} voiceMode={voiceMode} quiet={sending()} />}
      mentions={mentions.open() ? <RoamMentionList picker={mentions} /> : undefined}
      attachments={files.items().length ? <RoamAttachmentRow attachments={files} /> : undefined}
      followUps={
        <Show when={waiting().length || props.returned?.length}>
          <div class="flex flex-col gap-1" data-roam-queue="">
            <QueueFollowUps title="Steering at the next step" items={byMode('steer')} />
            <QueueFollowUps title="Waiting for this run" items={byMode('followUp')} />
            <For each={props.returned ?? []} keyed={(item) => item.item}>
              {(item) => (
                <div class="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                  <span class="min-w-0 flex-1 truncate" title={item().text || undefined}>
                    Not sent: {item().text || 'Image'}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Edit ${item().text || 'image'}`}
                    onClick={() => props.onTake?.(item().item)}
                  >
                    Edit
                  </Button>
                </div>
              )}
            </For>
          </div>
        </Show>
      }
      leadingActions={
        <>
          <ComposerAttachmentButton
            count={files.items().length}
            aria-label="Attach files"
            disabled={props.blocked !== undefined || (!props.location() && !props.beforeFiles)}
            onClick={() => picker()?.click()}
          />
          {/* The system's file picker needs a file field; the button above is what people see. */}
          <Input
            ref={setPicker}
            type="file"
            multiple
            class="hidden"
            tabindex={-1}
            aria-label="Files to attach"
            onChange={(event) => {
              void attach([...(event.currentTarget.files ?? [])])
              event.currentTarget.value = ''
            }}
          />
          {/* On a narrow screen the run's own buttons take this room until it ends. */}
          <div class={props.working ? 'hidden min-w-0 @md/composer:contents' : 'contents'}>
            {props.controls}
          </div>
        </>
      }
      trailingActions={
        <>
          {/* The first to go where there is no room for all: it is only read. */}
          <div
            class={
              props.working
                ? 'hidden @[36rem]/composer:contents'
                : 'hidden @[22rem]/composer:contents @max-[32rem]/composer:[&_[data-usage-cost]]:hidden'
            }
          >
            <Show when={props.usage}>{(usage) => <ChatUsage usage={usage()} />}</Show>
          </div>
          <ComposerVoiceButtons dictation={dictation} voiceMode={voiceMode} sending={sending()} />
          <Show when={props.working}>
            <Show when={props.onStop}>
              <PromptInputButton
                aria-label="Stop"
                tooltip="Stop"
                aria-busy={stopping() ? 'true' : undefined}
                disabled={stopping()}
                onClick={() => void stop()}
              >
                <Square class="fill-current" />
              </PromptInputButton>
            </Show>
            <PromptInputButton
              aria-label="Steer"
              tooltip="Steer: the agent takes it at its next step"
              disabled={props.blocked !== undefined || sending() || !ready()}
              onClick={() => void send('steer')}
            >
              <Target />
            </PromptInputButton>
            <PromptInputButton
              aria-label="Queue"
              tooltip="Queue: runs after the current work"
              disabled={props.blocked !== undefined || sending() || !ready()}
              onClick={() => void send('followUp')}
            >
              <ListPlus />
            </PromptInputButton>
          </Show>
        </>
      }
    />
  )
}
