import { appendArtifactPage, type ArtifactOlderPages } from '@adea-ai/data'
import type { AgentSummary, ArtifactSummary, ConversationParticipantRef } from '@adea-ai/types'
import { Check } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  lazy,
  Loading,
  onCleanup,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { workspaceStore } from '@adea-ai/state'
import { shortcutText, subscribeShortcuts } from '@adea-ai/dev-view/shortcuts'
import { focusDropped } from './keep-focus'
import { composerSendHint, composerSendKey, subscribeComposerSendKey } from './composer-send-key'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

import { ComposerAttachmentButton, ComposerMenuItem } from '@adea-ai/ui/components/conversation'
import { ChatInput } from '@adea-ai/dev-view/chat/chat-input'
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { artifactAttachment } from './artifact-attachment'
import { keyedRows } from './keyed-rows'
import {
  matchMentionAgents,
  mentionCatalogFor,
  openMentionStartAt,
  parseMentionRefs,
  sameArtifactAttachment,
  sameArtifactOption,
  sameSequence,
  type MentionCatalog,
  type MentionQueryCache,
} from './composer-projection'
import { mergeTranscription } from './transcription'
import { createClientRequestId } from './request-id'
import {
  ComposerVoiceButtons,
  ComposerVoiceStatus,
  createComposerVoiceMode,
  createDraftDictation,
} from './composer-voice'
import { attachmentsOf, changeAttachments } from './composer-keep'
import { submissionIdentity } from './composer-submission-identity'
import { createNoticeToast, notifyWarning } from '@adea-ai/app-ui/lib/notify'

const ComposerMentionList = lazy(() => import('./composer-mention-list'))

export type ComposerSubmission = Readonly<{
  artifactIds: readonly string[]
  bodyText: string
  idempotencyKey: string
  mentions: readonly ConversationParticipantRef[]
}>

/** The most artifacts one message may name; the server refuses more. */
const MESSAGE_ARTIFACT_LIMIT = 64

const NO_ARTIFACTS: readonly ArtifactSummary[] = []
const NO_IDS: readonly string[] = []
const NO_SUGGESTIONS: readonly AgentSummary[] = []

type AttachmentProjection = ReturnType<typeof artifactAttachment>

const CHECKING_ATTACHMENT: AttachmentProjection = {
  kind: 'other',
  name: 'Checking attachment…',
  status: 'unavailable',
}

type AttachmentCacheEntry = {
  artifact: ArtifactSummary | undefined
  fetching: boolean
  projection: AttachmentProjection
}

/**
 * `sent` marks a message the server has although `clearDraft` is false: its conversation is no longer
 * the one shown, so only the draft it was written in is cleared.
 */
export type ComposerSubmissionOutcome = Readonly<{ clearDraft: boolean; sent?: boolean }>

/** A message was not sent and the workspace it was written in is no longer open; its draft stays there. */
export class WorkspaceSwitchedError extends Error {
  readonly code = 'WORKSPACE_SWITCHED'
}

/**
 * Why a message was not sent, in plain words. A message needs this browser's connection to the
 * person's main machine, so a refusal for the lack of one says so instead of only "Not sent". Matched
 * by code, so the composer's graph stays clear of the API client. An error with `shown` has its own words.
 */
export function composerFailureMessage(error: unknown): string {
  const { code, shown } = (error ?? {}) as { code?: unknown; shown?: unknown }
  if (typeof shown === 'string') return `Not sent. ${shown} Your draft is kept.`
  if (code === 'WORKSPACE_SWITCHED')
    return 'Not sent because you switched workspaces. Your draft is kept there.'
  return code === 'MACHINE_NOT_CONNECTED'
    ? 'Not sent. Connect one of your machines to send messages. Your draft is kept.'
    : code === 'AGENT_GONE'
      ? `Not sent. ${(error as AgentGoneError).message} is no longer available. Your draft is kept.`
      : 'Not sent. Your draft is kept.'
}

/** A message was refused because its Agent, which the error names, was archived meanwhile. */
export class AgentGoneError extends Error {
  readonly code = 'AGENT_GONE'
}

/**
 * The server refused a retry key because it already has that message: an earlier send arrived and
 * its answer did not. Matched by text, as the server has no code of its own for it.
 */
export function messageAlreadyArrived(error: unknown): boolean {
  const { message, status } = (error ?? {}) as { message?: unknown; status?: unknown }
  return (
    status === 409 &&
    (message === 'Message idempotency conflict' || message === 'Lead turn model selection conflict')
  )
}

/**
 * A conversation's draft once the message `bodyText` was sent from it, or `undefined` when the draft
 * is other text by now. A kept draft read late, or a waiting message taken back to edit, may have
 * joined above the message while it was on its way: that stays.
 */
export function draftWithoutSent(draft: string, bodyText: string): string | undefined {
  const text = draft.trim()
  if (text === bodyText) return ''
  return text.endsWith(`\n\n${bodyText}`) ? text.slice(0, -bodyText.length).trimEnd() : undefined
}

/**
 * The retained submission whose attachments each conversation's draft was last given. Outside the
 * composer, like the draft: the submission can be acknowledged while no composer is mounted.
 */
const restoredAttachments = new Map<string, ComposerSubmission>()

export function MessageComposer(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  artifactPager?: ArtifactOlderPages
  channelId: string
  /** Pickers drawn in the composer's bottom bar after the attach button, such as the new-conversation pills. */
  controls?: JSX.Element
  disabled?: boolean
  draft: string
  /** What the empty field says; defaults to a generic prompt. */
  placeholder?: string
  submissionContext?: string
  onDraftChange: (value: string) => void
  onSubmit: (submission: ComposerSubmission) => Promise<void | ComposerSubmissionOutcome>
  /** Called when an Agent is picked from the @ list, after its name is put in the draft. */
  onMention?: (agent: AgentSummary) => void
  /** Who a text mentions, where the names alone do not say it; by name without it. */
  mentionsIn?: (text: string) => readonly ConversationParticipantRef[]
  /** The thread this composer replies to, drawn as the shared reply strip. */
  replyTo?: { label: string; onDismiss: () => void }
  /** One line under the composer box, such as whether the lead is ready. */
  footer?: JSX.Element
  /**
   * A submission sent from elsewhere whose outcome is not known, such as a new conversation's
   * opening message. Its attachments are restored, and sending the same text again reuses its
   * idempotency key, so a retry after a lost response cannot duplicate the message.
   */
  retained?: ComposerSubmission
  /** Called with its conversation once a retained submission has been sent again and acknowledged. */
  onRetainedSettled?: (channelId: string) => void
  /**
   * Called when a message is confirmed sent after the person left the conversation it was written in
   * (this composer shows another one, or is gone). The host clears that conversation's draft if it
   * still holds the text; otherwise the sent message waits there to be sent twice.
   */
  onSentAway?: (channelId: string, bodyText: string) => void
  /**
   * Why the retained submission failed where it was sent, shown like a failure of this composer's
   * own send until the person sends again.
   */
  retainedFailure?: string
  /** Dictation; without a client the microphone button stays disabled and says why. */
  voice?: VoiceClient
  /**
   * Voice mode: resolves with the next Agent reply after a spoken message is sent, to be read
   * aloud (undefined when none comes or `signal` aborts). Without it the composer has no voice mode.
   * It must belong to this composer's conversation: a new one (the conversation, workspace or
   * audience changed) ends the voice turn in progress and starts voice mode afresh.
   */
  voiceReply?: (signal: AbortSignal) => Promise<string | undefined>
  /**
   * The host's explicit grant that voice mode can run here (ADEA Desktop, over the shell's voice
   * helpers). Without it the button stays disabled with "Voice mode is available in ADEA Desktop",
   * whatever the voice client can do.
   */
  desktopVoiceMode?: boolean
}) {
  // What is attached in each conversation: one composer follows the open conversation, so what was
  // picked for one is never shown, or sent, in another. Kept with the draft text (composer-keep.ts),
  // so leaving the page, or closing the app, and coming back finds both.
  const attachmentIds = createMemo(
    () => attachmentsOf(workspaceStore.getState(), props.channelId),
    {
      equals: (previous, next) => sameSequence(previous, next),
    }
  )
  const attachedIds = createMemo(() => new Set(attachmentIds()))
  const attachmentCache = new Map<string, AttachmentCacheEntry>()
  const [attachmentsOpen, setAttachmentsOpen] = createSignal(false)
  // One composer stays while the person moves between conversations, so a send in flight and a
  // failed one belong to the conversation they started in, not to the one shown.
  const [sendingIn, setSendingIn] = createSignal<ReadonlySet<string>>(new Set())
  const sending = createMemo(() => sendingIn().has(props.channelId))
  const setSending = (channelId: string, value: boolean) =>
    setSendingIn((current) => {
      const next = new Set(current)
      if (value) next.add(channelId)
      else next.delete(channelId)
      return next
    })
  const [submissionErrors, setSubmissionErrors] = createSignal<ReadonlyMap<string, string>>(
    new Map()
  )
  const submissionError = createMemo(() => submissionErrors().get(props.channelId))
  const setSubmissionError = (channelId: string, message: string | undefined) =>
    setSubmissionErrors((current) => {
      const next = new Map(current)
      if (message) next.set(channelId, message)
      else next.delete(channelId)
      return next
    })
  // Read once its conversation has been shown with it: coming back does not say it again.
  createEffect(
    () => props.channelId,
    (_shown, left) => {
      if (left !== undefined) {
        setSubmissionError(left, undefined)
        attachmentCache.clear()
      }
    }
  )
  // Why the last send failed, as a toast keyed to this conversation: a row above the field would
  // push the composer up. It shows until the person sends again.
  createNoticeToast(() => (sending() ? undefined : (submissionError() ?? props.retainedFailure)), {
    key: `composer-not-sent:${untrack(() => props.channelId)}`,
  })
  let textarea: HTMLTextAreaElement | undefined
  let composerRegion: HTMLElement | undefined
  let disposed = false
  // A retained submission restores its attachments, once. When it is acknowledged, here or while its
  // conversation is not shown, they were sent and leave with it.
  createEffect(
    () => [props.channelId, props.retained] as const,
    ([channelId, retained]) => {
      const last = restoredAttachments.get(channelId)
      if (retained) {
        if (retained === last && workspaceStore.snapshot().draftAttachments[channelId]) return
        restoredAttachments.set(channelId, retained)
        changeAttachments(channelId, () => retained.artifactIds)
      } else if (last) {
        restoredAttachments.delete(channelId)
        changeAttachments(channelId, (ids) => ids.filter((id) => !last.artifactIds.includes(id)))
      }
    }
  )
  const artifacts = createMemo(() =>
    appendArtifactPage(props.artifacts, props.artifactPager?.older ?? NO_ARTIFACTS)
  )
  const artifactRowList = keyedRows(artifacts, (artifact) => artifact.id, sameArtifactOption)
  const artifactRows = createMemo(() => artifactRowList(), {
    equals: (previous, next) => sameSequence(previous, next),
  })
  const visibleArtifacts = createMemo(() => {
    const byId = new Map<string, ArtifactSummary>()
    for (const artifact of artifacts()) byId.set(artifact.id, artifact)
    return byId
  })
  const missingDraftIds = createMemo(
    () => {
      const visible = visibleArtifacts()
      let missing: string[] | undefined
      for (const id of attachmentIds()) {
        if (visible.has(id)) continue
        if (!missing) missing = []
        missing.push(id)
      }
      return missing ?? NO_IDS
    },
    { equals: (previous, next) => sameSequence(previous, next) }
  )
  const draftLookup = props.artifactPager?.useDraftLookup(missingDraftIds)
  const draftArtifacts = createMemo(() => {
    const byId = new Map<string, ArtifactSummary>()
    const rows = draftLookup?.artifacts
    if (rows) for (const row of rows) byId.set(row.id, row)
    return byId
  })
  const draftAttachment = (id: string): AttachmentProjection => {
    const artifact = visibleArtifacts().get(id) ?? draftArtifacts().get(id)
    const fetching = artifact === undefined && Boolean(draftLookup?.fetching)
    const cached = attachmentCache.get(id)
    if (cached && cached.fetching === fetching && sameArtifactAttachment(cached.artifact, artifact))
      return cached.projection
    const projection =
      artifact === undefined && fetching ? CHECKING_ATTACHMENT : artifactAttachment(artifact)
    if (cached) {
      cached.artifact = artifact
      cached.fetching = fetching
      cached.projection = projection
    } else attachmentCache.set(id, { artifact, fetching, projection })
    return projection
  }

  onCleanup(() => {
    disposed = true
  })

  const focusDraft = (caret?: 'end') =>
    requestAnimationFrame(() => {
      if (!textarea) return
      textarea.focus()
      // A draft rewritten while the field was unfocused can leave the caret at 0.
      if (caret === 'end') textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })

  // Gives the focus back after a send took it, so the next message can be typed straight away. A
  // person who has since moved to another control or conversation keeps their place.
  const resumeTyping = (channelId: string) =>
    requestAnimationFrame(() => {
      const focused = document.activeElement
      if (disposed || props.channelId !== channelId || (focused && focused !== document.body))
        return
      textarea?.focus()
    })

  // The shared field spreads its props onto the textarea, so a new `value` on
  // every keystroke re-applies all of its attributes. Typing already put the
  // text in the field: the field's value prop changes only when the draft turns
  // empty or non-empty (what its send control reads), and any other draft the
  // field does not already hold (a send cleared it, a mention was inserted, the
  // conversation changed) is written to the field directly.
  const draftShape = createMemo(() => props.draft, {
    equals: (previous, next) => !previous?.trim() === !next.trim(),
  })
  // Subscribes to the draft's shape only, but always hands over the current draft: Solid 2
  // re-applies a bound `value` whenever the field's spread re-runs for any prop, so a value
  // that kept an older draft would write it back over what the field holds.
  const fieldValue = () => {
    void draftShape()
    return untrack(() => props.draft)
  }
  createEffect(
    () => props.draft,
    (draft) => {
      if (textarea && textarea.value !== draft) textarea.value = draft
    }
  )

  const openMention = createMemo(() => openMentionStartAt(props.draft))
  // Escape closed the menu for the mention being typed; the next one opens it again.
  const [mentionClosed, setMentionClosed] = createSignal(false)
  const mentionKey = createMemo(() => `${props.channelId}:${openMention()}`)
  createEffect(mentionKey, () => {
    setMentionClosed(false)
  })
  // Folding each Agent's name is the expensive part of the @ list; keep it beside the catalog so
  // typing a query only folds the query. The cache lives outside a memo so the catalog is not
  // folded on mount or refetched while the list is closed, and equal names keep their folds across
  // an unchanged refresh of the Agent objects.
  let mentionCatalog: MentionCatalog | undefined
  const mentionQueryCache: MentionQueryCache = {}
  const mentionSuggestions = createMemo((previous?: readonly AgentSummary[]) => {
    const start = openMention()
    if (start === undefined || mentionClosed())
      return previous && previous.length === 0 ? previous : NO_SUGGESTIONS
    mentionCatalog = mentionCatalogFor(mentionCatalog, props.agents)
    const next = matchMentionAgents(mentionCatalog, props.draft.slice(start + 1), mentionQueryCache)
    return previous && sameSequence(previous, next) ? previous : next
  })

  // Marked as handled, so the thread behind the composer stays open.
  const closeMentions = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    if (!mentionSuggestions().length) return
    event.preventDefault()
    setMentionClosed(true)
  }

  // The field keeps focus and hands the open list its keys. No row is lit until an arrow lights
  // one, so Enter sends as ever for whoever typed the name out.
  const mentionListId = `composer-mentions-${createUniqueId()}`
  const mentionId = (index: number) => `${mentionListId}-${index}`
  const [litMention, setLitMention] = createSignal<number>()
  createEffect(
    () => {
      const suggestions = mentionSuggestions()
      // Subscribers still reset the lit row when the query or catalog changes even if the same
      // Agents stay matched, without rebuilding ids and joining them on every keystroke.
      if (suggestions.length) {
        void props.draft
        void props.agents
      }
      return suggestions
    },
    () => {
      setLitMention(undefined)
    }
  )
  const mentionAria = createMemo(
    () => {
      const lit = litMention()
      return mentionSuggestions().length
        ? { list: mentionListId, row: lit === undefined ? undefined : mentionId(lit) }
        : undefined
    },
    {
      equals: (previous, next) => previous?.list === next?.list && previous?.row === next?.row,
    }
  )
  createEffect(
    () => mentionAria(),
    (shown) => {
      for (const [name, value] of [
        ['aria-controls', shown?.list],
        ['aria-activedescendant', shown?.row],
      ] as const)
        if (value) textarea?.setAttribute(name, value)
        else textarea?.removeAttribute(name)
    }
  )
  const onMentionKey = (event: KeyboardEvent): boolean => {
    const agents = mentionSuggestions()
    if (!agents.length || event.isComposing) return false
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false
    const lit = litMention()
    const caretAtEnd = textarea?.selectionStart === textarea?.value.length
    if (event.key === 'Escape') setMentionClosed(true)
    else if (event.key === 'ArrowDown' && caretAtEnd)
      setLitMention(((lit ?? -1) + 1) % agents.length)
    else if (event.key === 'ArrowUp' && caretAtEnd) setLitMention((lit || agents.length) - 1)
    else if ((event.key === 'Enter' || event.key === 'Tab') && lit !== undefined && agents[lit])
      insertMention(agents[lit])
    else return false
    return true
  }

  /** By conversation: settles once the message being sent is answered; a spoken one waits for it. */
  const sendsInFlight = new Map<string, Promise<void>>()

  const submit = async () => {
    await send()
  }

  /**
   * Sends the draft, or `spoken` (a voice mode transcript) on its own: a spoken message takes no
   * attachments, leaves the draft as it is and gets a fresh idempotency key, so saying the same
   * words twice sends two messages. One that fails goes to the draft, so the words are not lost.
   * Resolves whether the message was sent.
   */
  const send = async (spoken?: string, spokenIn?: string): Promise<boolean> => {
    const bodyText = (spoken ?? props.draft).trim()
    const channelId = props.channelId
    // A spoken message goes only to the conversation it was spoken in.
    if (spoken !== undefined && (disposed || spokenIn !== channelId)) return false
    if (!bodyText || props.disabled || sending()) return false
    // The field is disabled while a message is on its way, and a disabled field loses the focus.
    const typing = textarea !== undefined && document.activeElement === textarea
    setSending(channelId, true)
    setSubmissionError(channelId, undefined)
    const answered = Promise.withResolvers<void>()
    sendsInFlight.set(channelId, answered.promise)
    const content = {
      artifactIds: spoken === undefined ? attachmentIds() : [],
      bodyText,
      mentions:
        props.mentionsIn?.(bodyText) ??
        parseMentionRefs(bodyText, mentionCatalogFor(mentionCatalog, props.agents)),
    }
    const identity = () => ({
      channelId,
      ...content,
      submissionContext: props.submissionContext,
    })
    const spokenKey = spoken === undefined ? undefined : createClientRequestId()
    try {
      if (spokenKey !== undefined) {
        const outcome = await props.onSubmit({ ...content, idempotencyKey: spokenKey })
        return outcome?.clearDraft !== false
      }
      // What is said after this belongs to no draft, so the microphone does not stay open for it.
      dictation.sent()
      const retained = props.retained
      const retry =
        retained !== undefined &&
        retained.bodyText === bodyText &&
        retained.artifactIds.length === content.artifactIds.length &&
        retained.artifactIds.every((id, index) => content.artifactIds[index] === id)
      const submission = retry
        ? retained
        : { ...content, idempotencyKey: submissionIdentity.key(identity()) }
      const outcome = await props.onSubmit(submission)
      const sent = outcome?.clearDraft !== false || outcome.sent === true
      if (sent) {
        if (retry) {
          restoredAttachments.delete(channelId)
          props.onRetainedSettled?.(channelId)
        }
        // Whatever is shown now, the same words sent again are a new message.
        submissionIdentity.reset(channelId, submission.idempotencyKey)
        // One attached while this message was on its way stays for the next.
        changeAttachments(channelId, (ids) => ids.filter((id) => !content.artifactIds.includes(id)))
        if (disposed || props.channelId !== channelId) props.onSentAway?.(channelId, bodyText)
        else {
          const rest = draftWithoutSent(props.draft, bodyText)
          if (rest !== undefined) props.onDraftChange(rest)
        }
      }
      return sent
    } catch (caught) {
      if (disposed) return false
      if (spokenKey !== undefined) {
        // The words go to the draft of the conversation they were said in, or nowhere.
        if (props.channelId !== channelId) return false
        submissionIdentity.retain(identity(), spokenKey)
        props.onDraftChange(mergeTranscription(props.draft, bodyText))
      }
      setSubmissionError(channelId, composerFailureMessage(caught))
      return false
    } finally {
      if (!disposed) {
        setSending(channelId, false)
        if (typing) resumeTyping(channelId)
      }
      sendsInFlight.delete(channelId)
      answered.resolve()
    }
  }

  const detach = (artifactId: string) =>
    changeAttachments(props.channelId, (ids) => ids.filter((id) => id !== artifactId))

  const removeAttachment = (artifactId: string) => {
    // The chip goes with the button that was pressed. A tap on a phone never raises its keyboard.
    const fromKeyboard = document.activeElement?.matches(':focus-visible')
    detach(artifactId)
    if (fromKeyboard)
      requestAnimationFrame(() => {
        if (focusDropped()) textarea?.focus()
      })
  }

  const attach = (artifactId: string) => {
    if (attachmentIds().length >= MESSAGE_ARTIFACT_LIMIT) {
      notifyWarning(
        `A message can carry up to ${MESSAGE_ARTIFACT_LIMIT} Artifacts. Remove one first.`,
        { key: 'composer-attachment-limit' }
      )
      return
    }
    changeAttachments(props.channelId, (ids) => [...ids, artifactId])
  }

  const insertMention = (agent: AgentSummary) => {
    const start = openMentionStartAt(props.draft) ?? props.draft.length
    props.onDraftChange(`${props.draft.slice(0, start)}@${agent.name} `)
    props.onMention?.(agent)
    focusDraft('end')
  }

  const dictation = createDraftDictation({
    voice: () => props.voice,
    target: () => props.channelId,
    draft: () => props.draft,
    onDraftChange: (draft) => props.onDraftChange(draft),
    onSettled: () => focusDraft('end'),
    onSubmit: () => void submit(),
  })
  const voiceMode = createComposerVoiceMode({
    voice: () => (props.desktopVoiceMode ? props.voice : undefined),
    target: () => props.channelId,
    reply: () => props.voiceReply,
    sending: (channelId) => sendsInFlight.get(channelId),
    send: (transcript, channelId) => send(transcript, channelId),
  })

  // An older page of artifacts that would not load, beside the picker's own Load older button.
  createNoticeToast(
    () =>
      props.artifactPager?.hasOlder && props.artifactPager.failed
        ? 'Couldn’t load older artifacts. Try again.'
        : undefined,
    { key: 'composer-older-artifacts-error' }
  )

  const [sendKey, setSendKey] = createSignal(composerSendKey())
  onCleanup(subscribeComposerSendKey(() => setSendKey(composerSendKey())))
  // The focus chord as the person has it (Settings › Keyboard shortcuts).
  const [focusComposerKeys, setFocusComposerKeys] = createSignal(
    shortcutText('agent.focus-composer')
  )
  onCleanup(subscribeShortcuts(() => setFocusComposerKeys(shortcutText('agent.focus-composer'))))

  return (
    <ChatInput
      ref={(element) => {
        composerRegion = element
        // Before the field sees it: an open mention list takes the arrows, Enter and Escape.
        element.addEventListener(
          'keydown',
          (event) => {
            if (event.target !== textarea || !onMentionKey(event)) return
            event.preventDefault()
            event.stopPropagation()
          },
          true
        )
        element.addEventListener('keydown', closeMentions)
      }}
      label={props.replyTo ? `Reply to ${props.replyTo.label}` : 'Message composer'}
      inputRef={(element) => {
        textarea = element
      }}
      inputId={`composer-${props.channelId}`}
      inputDescription={[
        composerSendHint(sendKey(), platformModifierKey()),
        ...(focusComposerKeys() ? [`${focusComposerKeys()} focus`] : []),
      ].join(' · ')}
      resetKey={props.channelId}
      value={fieldValue()}
      onValueChange={(value) => {
        // Emptied by hand: what is written next is a new message, not a retry of the last one.
        if (!value.trim()) submissionIdentity.reset(props.channelId)
        props.onDraftChange(value)
      }}
      onSubmit={submit}
      placeholder={
        props.disabled ? 'Messaging is unavailable' : (props.placeholder ?? 'Type something...')
      }
      disabled={props.disabled}
      // Not disabled: a disabled field drops the focus of the person who just pressed Enter.
      readOnly={sending()}
      replyTo={props.replyTo}
      status={
        <>
          <ComposerVoiceStatus dictation={dictation} voiceMode={voiceMode} quiet={sending()} />
          <Show when={mentionSuggestions().length}>
            {(count) => (
              <p class="visually-hidden">
                {`${count()} ${count() === 1 ? 'Agent' : 'Agents'} to mention, use the arrow keys`}
              </p>
            )}
          </Show>
        </>
      }
      attachments={
        attachmentIds().length ? (
          <AttachmentList aria-label="Selected attachments">
            <For each={attachmentIds()}>
              {(artifactId) => (
                <li class="min-w-0">
                  <Attachment
                    {...draftAttachment(artifactId)}
                    onRemove={() => removeAttachment(artifactId)}
                  />
                </li>
              )}
            </For>
          </AttachmentList>
        ) : undefined
      }
      mentions={
        mentionSuggestions().length ? (
          <Loading>
            <ComposerMentionList
              id={mentionListId}
              rowId={mentionId}
              agents={mentionSuggestions()}
              lit={litMention()}
              onLight={setLitMention}
              onPick={insertMention}
            />
          </Loading>
        ) : undefined
      }
      leadingActions={
        <>
          <Popover open={attachmentsOpen()} onOpenChange={setAttachmentsOpen} placement="top-start">
            <PopoverTrigger
              as={ComposerAttachmentButton}
              count={attachmentIds().length}
              open={attachmentsOpen()}
              aria-label={
                attachmentIds().length === 0
                  ? 'Attach an Artifact'
                  : `${attachmentIds().length} Artifact${attachmentIds().length === 1 ? '' : 's'} attached, add an Artifact`
              }
              disabled={props.disabled || (!artifacts().length && !props.artifactPager?.hasOlder)}
            />
            <PopoverContent
              aria-label="Attach Artifact"
              class="w-64"
              hideArrow
              onInteractOutside={(event) => {
                // A staged chip and the draft still belong to the picker’s composer.
                const original = event.detail.originalEvent
                const target =
                  original instanceof FocusEvent && original.type === 'focusout'
                    ? (original.relatedTarget ?? original.target)
                    : original?.target
                if (target instanceof Node && composerRegion?.contains(target))
                  event.preventDefault()
              }}
            >
              <div role="group" aria-label="Attach Artifact" class="flex max-h-56 flex-col">
                <div class="text-muted-foreground px-2 py-1 text-2xs shrink-0 font-semibold">
                  Attach Artifact
                </div>
                {/* The padding, taken back by the margin, is the room MenuSearch's field spans. */}
                <div class="-mx-1 -mt-1 min-h-0 overflow-y-auto px-1 pt-1">
                  <MenuSearch items={artifactRows()} text={(entry) => entry.item().filename}>
                    {(shown) => (
                      <For each={shown()}>
                        {(entry) => {
                          const attached = createMemo(() => attachedIds().has(entry.item().id))
                          const attachment = createMemo(() => artifactAttachment(entry.item()))
                          return (
                            <ComposerMenuItem
                              type="button"
                              aria-pressed={attached() ? 'true' : 'false'}
                              disabled={attachment().status !== 'ready'}
                              onClick={() =>
                                attached() ? detach(entry.item().id) : attach(entry.item().id)
                              }
                            >
                              <span class="min-w-0 flex-1 truncate">{attachment().name}</span>
                              <Show
                                when={attachment().statusLabel}
                                fallback={
                                  <Show when={attached()}>
                                    <Check aria-hidden="true" />
                                  </Show>
                                }
                              >
                                {(statusLabel) => (
                                  <small class="text-muted-foreground">{statusLabel()}</small>
                                )}
                              </Show>
                            </ComposerMenuItem>
                          )
                        }}
                      </For>
                    )}
                  </MenuSearch>
                </div>
                <Show when={props.artifactPager?.hasOlder ? props.artifactPager : undefined}>
                  {(pager) => (
                    <div class="shrink-0">
                      <ComposerMenuItem
                        type="button"
                        aria-busy={pager().loading}
                        disabled={pager().loading}
                        onClick={() => void pager().loadOlder()}
                      >
                        <Show when={pager().loading}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Load older
                      </ComposerMenuItem>
                    </div>
                  )}
                </Show>
              </div>
            </PopoverContent>
          </Popover>
          {props.controls}
        </>
      }
      trailingActions={
        <>
          <ComposerVoiceButtons
            dictation={dictation}
            voiceMode={voiceMode}
            disabled={props.disabled}
            sending={sending()}
          />
        </>
      }
      footer={props.footer}
    />
  )
}
