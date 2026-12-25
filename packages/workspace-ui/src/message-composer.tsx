import { appendArtifactPage, type ArtifactOlderPages } from '@adea-ai/data'
import type { AgentSummary, ArtifactSummary, ConversationParticipantRef } from '@adea-ai/types'
import { AtSign, Check } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { shortcutText, subscribeShortcuts } from '@adea-ai/dev-view/shortcuts'
import { composerSendHint, composerSendKey, subscribeComposerSendKey } from './composer-send-key'
import {
  createVoiceConversation,
  VoiceConversationButton,
  VoiceConversationStatus,
  type VoiceClient,
} from '@adea-ai/app-framework/voice'

import {
  ComposerAttachmentButton,
  ComposerMenu,
  ComposerMenuItem,
} from '@adea-ai/ui/components/conversation'
import { ChatInput } from '@adea-ai/dev-view/chat/chat-input'
import { SourceDictationButton } from '@adea-ai/dev-view/dictation'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { artifactAttachment } from './artifact-attachment'
import { keyedRows } from './keyed-rows'
import { mergeTranscription } from './transcription'
import { createClientRequestId } from './request-id'
import { createVoiceModeFence } from './voice-mode-fence'
import { createVoiceDictation } from './voice-dictation'
import { createComposerSubmissionIdentity } from './composer-submission-identity'
import { parseAgentMentions } from './workspace-text-match'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

export type ComposerSubmission = Readonly<{
  artifactIds: readonly string[]
  bodyText: string
  idempotencyKey: string
  mentions: readonly ConversationParticipantRef[]
}>

/** `sent` says the message was taken although its conversation is no longer the one shown. */
export type ComposerSubmissionOutcome = Readonly<{ clearDraft: boolean; sent?: boolean }>

/**
 * Why a message was not sent, in plain words. A message needs this browser's connection to the
 * person's main machine, so a refusal for the lack of one says so instead of only "Not sent". Matched
 * by code, so the composer's graph stays clear of the API client.
 */
export function composerFailureMessage(error: unknown): string {
  return (error as { code?: unknown } | undefined)?.code === 'MACHINE_NOT_CONNECTED'
    ? 'Not sent. Connect one of your machines to send messages. Your draft is kept.'
    : 'Not sent. Your draft is kept.'
}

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
  /** Called when a message was taken after this composer moved to another conversation or closed. */
  onSentElsewhere?: (channelId: string, bodyText: string) => void
  onSubmit: (submission: ComposerSubmission) => Promise<void | ComposerSubmissionOutcome>
  /** Called when an Agent is picked from the @ list, after its name is put in the draft. */
  onMention?: (agent: AgentSummary) => void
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
  /** Called once a retained submission has been sent again and acknowledged. */
  onRetainedSettled?: (channelId: string) => void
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
  // Seeded from a retained submission present at mount; one that arrives later is taken below.
  // Kept per conversation, as the drafts are: one composer serves every conversation it is moved to.
  const [attachmentsOf, setAttachmentsOf] = createSignal<
    Readonly<Record<string, readonly string[]>>
  >(untrack(() => (props.retained ? { [props.channelId]: props.retained.artifactIds } : {})))
  const attachmentIds = createMemo(() => attachmentsOf()[props.channelId] ?? [])
  const setAttachmentIds = (
    change: (ids: readonly string[]) => readonly string[],
    channelId = untrack(() => props.channelId)
  ) =>
    setAttachmentsOf((current) => ({ ...current, [channelId]: change(current[channelId] ?? []) }))
  const [attachmentsOpen, setAttachmentsOpen] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [submissionError, setSubmissionError] = createSignal<string>()
  // Why the last send failed, as a toast keyed to this conversation: a row above the field would
  // push the composer up. It shows until the person sends again.
  createNoticeToast(() => (sending() ? undefined : (submissionError() ?? props.retainedFailure)), {
    key: `composer-not-sent:${untrack(() => props.channelId)}`,
  })
  let textarea: HTMLTextAreaElement | undefined
  let composerRegion: HTMLElement | undefined
  let disposed = false
  const submissionIdentity = createComposerSubmissionIdentity(createClientRequestId)
  // A retained submission that arrives after mount restores its attachments too.
  createEffect(
    () => props.retained,
    (retained) => {
      if (retained) setAttachmentIds(() => retained.artifactIds)
    },
    { defer: true }
  )
  const artifacts = createMemo(() =>
    appendArtifactPage(props.artifacts, props.artifactPager?.older ?? [])
  )
  const artifactRows = keyedRows(artifacts, (artifact) => artifact.id)
  const visibleArtifacts = createMemo(() => new Map(artifacts().map((row) => [row.id, row])))
  const missingDraftIds = createMemo(() =>
    attachmentIds().filter((id) => !visibleArtifacts().has(id))
  )
  const draftLookup = props.artifactPager?.useDraftLookup(missingDraftIds)
  const draftArtifacts = createMemo(
    () => new Map(draftLookup?.artifacts.map((row) => [row.id, row]))
  )
  const draftAttachment = (id: string): ReturnType<typeof artifactAttachment> => {
    const artifact = visibleArtifacts().get(id) ?? draftArtifacts().get(id)
    if (!artifact && draftLookup?.fetching)
      return { kind: 'other', name: 'Checking attachment…', status: 'unavailable' }
    return artifactAttachment(artifact)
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

  const mentionSuggestions = createMemo(() => {
    const match = props.draft.match(/(?:^|\s)@([^\n]*)$/)
    if (!match) return []
    const query = match[1]?.toLocaleLowerCase() ?? ''
    return props.agents.filter(({ name }) => name.toLocaleLowerCase().includes(query)).slice(0, 5)
  })

  const submit = async () => {
    await send()
  }

  /**
   * Sends the draft, or `spoken` (a voice mode transcript) on its own: a spoken message takes no
   * attachments, leaves the draft as it is and gets a fresh idempotency key, so saying the same
   * words twice sends two messages. Resolves whether the message was sent.
   */
  const send = async (spoken?: string, spokenIn?: string): Promise<boolean> => {
    const bodyText = (spoken ?? props.draft).trim()
    const channelId = props.channelId
    // A spoken message goes only to the conversation it was spoken in.
    if (spoken !== undefined && (disposed || spokenIn !== channelId)) return false
    if (!bodyText || props.disabled || sending()) return false
    const onSentElsewhere = props.onSentElsewhere
    setSending(true)
    setSubmissionError(undefined)
    // What the field shows is what goes: a dictation still listening ends here, its words kept.
    if (spoken === undefined && dictation().state() !== 'idle') {
      dictationFinished = true
      void dictation().cancel()
    }
    try {
      const content = {
        artifactIds: spoken === undefined ? attachmentIds() : [],
        bodyText,
        mentions: parseAgentMentions(bodyText, props.agents),
      }
      if (spoken !== undefined) {
        const outcome = await props.onSubmit({
          ...content,
          idempotencyKey: createClientRequestId(),
        })
        return outcome?.clearDraft !== false
      }
      const retained = props.retained
      const retry =
        retained !== undefined &&
        retained.bodyText === bodyText &&
        retained.artifactIds.length === content.artifactIds.length &&
        retained.artifactIds.every((id, index) => content.artifactIds[index] === id)
      const outcome = await props.onSubmit(
        retry
          ? retained
          : {
              ...content,
              idempotencyKey: submissionIdentity.key({
                channelId,
                ...content,
                submissionContext: props.submissionContext,
              }),
            }
      )
      const sent = outcome?.clearDraft !== false || outcome.sent === true
      if (retry && sent) props.onRetainedSettled?.(channelId)
      if (sent && (disposed || props.channelId !== channelId)) {
        onSentElsewhere?.(channelId, bodyText)
        if (!disposed) setAttachmentIds(() => [], channelId)
        submissionIdentity.reset(channelId)
      } else if (props.draft.trim() === bodyText && outcome?.clearDraft !== false) {
        props.onDraftChange('')
        setAttachmentIds(() => [])
        submissionIdentity.reset(channelId)
      }
      return outcome?.clearDraft !== false
    } catch (caught) {
      if (!disposed && props.channelId === channelId)
        setSubmissionError(composerFailureMessage(caught))
      return false
    } finally {
      if (!disposed) setSending(false)
    }
  }

  const detach = (artifactId: string) =>
    setAttachmentIds((ids) => ids.filter((id) => id !== artifactId))

  const insertMention = (agent: AgentSummary) => {
    props.onDraftChange(props.draft.replace(/@[^\n]*$/, `@${agent.name} `))
    props.onMention?.(agent)
    focusDraft('end')
  }

  // Dictation writes into the draft as it hears: each partial replaces the previous one after the
  // draft as it stood when dictation started, and the final text settles it there, editable. A
  // dictation that ends without text (cancelled, nothing heard) puts the draft back.
  const dictation = createMemo(() => createVoiceDictation(props.voice))
  let dictationBase = ''
  let dictationShown: string | undefined
  let dictationFinished = false
  // The conversation being dictated in: what it hears never lands in another one's draft.
  let dictationChannel: string | undefined
  const showDictation = (text: string) => {
    dictationShown = mergeTranscription(dictationBase, text)
    props.onDraftChange(dictationShown)
  }
  const untouched = () =>
    props.channelId === dictationChannel && props.draft === (dictationShown ?? dictationBase)
  createEffect(
    () => props.channelId,
    () => {
      void untrack(dictation).cancel()
    },
    { defer: true }
  )
  createEffect(
    () => dictation().state(),
    (state, previous) => {
      if (state !== 'idle' && (previous === undefined || previous === 'idle')) {
        dictationBase = props.draft
        dictationChannel = props.channelId
        dictationShown = undefined
        dictationFinished = false
      } else if (state === 'idle' && previous !== undefined && previous !== 'idle') {
        // Cancelled or failed: the partial text goes and the draft as it was comes back.
        if (!dictationFinished && dictationShown !== undefined && untouched())
          props.onDraftChange(dictationBase)
        else if (dictationFinished && untouched()) focusDraft('end')
        dictationShown = undefined
      }
    }
  )
  const onDictationText = (text: string, final: boolean) => {
    // Once sent, a final text already on its way has nothing left to settle.
    if (disposed || dictationFinished) return
    if (final) dictationFinished = true
    // Typing during dictation wins: the person's edits are never overwritten.
    if (!untouched()) return
    if (text.trim()) showDictation(text)
    else if (final) props.onDraftChange(dictationBase)
  }
  // Opted in (Settings › Voice › Send after dictating): the message goes once the text is in, as
  // long as it added words and the draft still reads as the dictated text.
  const onDictationFinal = (text: string) => {
    const merged = mergeTranscription(dictationBase, text)
    if (merged === dictationBase) return
    void Promise.resolve().then(() => {
      if (!disposed && props.channelId === dictationChannel && props.draft === merged) void submit()
    })
  }

  // Voice mode: the final transcript goes as the message, and the Agent's reply is read aloud.
  // Talking over the reply stops it; the reply watch ends with the turn's signal. One conversation
  // belongs to one reply source and one channel: when either changes, the old one is disposed (its
  // microphone, speech and pending answer end) and its turn can neither send nor read a reply here.
  // The fence makes a Stop or Escape final even while the permission prompt or the registration
  // is still pending: nothing that completes for an ended opening starts listening.
  const voiceFence = createVoiceModeFence()
  onCleanup(voiceFence.end)
  const voiceClient = createMemo(() =>
    voiceFence.client(
      props.desktopVoiceMode && props.voice?.platform === 'desktop' ? props.voice : undefined
    )
  )
  const conversation = createMemo(() => {
    const reply = props.voiceReply
    if (!reply) return undefined
    const channelId = props.channelId
    let ended = false
    onCleanup(() => {
      ended = true
      voiceFence.end()
    })
    return voiceFence.conversation(
      createVoiceConversation(voiceClient(), {
        respond: async (transcript, signal) => {
          if (ended || signal.aborted) return undefined
          const watch = new AbortController()
          const stopWatching = () => watch.abort()
          signal.addEventListener('abort', stopWatching, { once: true })
          // Watch before sending, so a fast reply is not missed.
          const replied = reply(watch.signal)
          try {
            if (!(await send(transcript, channelId)) || ended || signal.aborted) return undefined
            const text = await replied
            return ended || signal.aborted ? undefined : text
          } finally {
            signal.removeEventListener('abort', stopWatching)
            watch.abort()
          }
        },
      })
    )
  })
  const conversing = () => (conversation()?.state() ?? 'off') !== 'off'

  // A dictation failure is a toast; the composer's status line keeps only "Listening…".
  createNoticeToast(() => dictation().error(), {
    key: `composer-dictation-error:${untrack(() => props.channelId)}`,
  })
  // An older page of artifacts that would not load, beside the picker's own Load older button.
  createNoticeToast(
    () =>
      props.artifactPager?.hasOlder && props.artifactPager.failed
        ? 'Couldn’t load older artifacts. Try again.'
        : undefined,
    { key: 'composer-older-artifacts-error' }
  )

  const dictationStatus = (
    <Show
      when={
        conversation() && (conversing() || conversation()?.error()) ? conversation() : undefined
      }
      keyed
      fallback={
        <Show when={!dictation().error() && !sending() && dictation().state() === 'listening'}>
          <p class="text-muted-foreground px-2 text-xs">Listening…</p>
        </Show>
      }
    >
      {(current) => <VoiceConversationStatus conversation={current} />}
    </Show>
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
      onValueChange={props.onDraftChange}
      onSubmit={submit}
      placeholder={
        props.disabled ? 'Messaging is unavailable' : (props.placeholder ?? 'Type something...')
      }
      disabled={props.disabled || sending()}
      replyTo={props.replyTo}
      status={dictationStatus}
      attachments={
        attachmentIds().length ? (
          <AttachmentList aria-label="Selected attachments">
            <For each={attachmentIds()}>
              {(artifactId) => (
                <li class="min-w-0">
                  <Attachment
                    {...draftAttachment(artifactId)}
                    onRemove={() => detach(artifactId)}
                  />
                </li>
              )}
            </For>
          </AttachmentList>
        ) : undefined
      }
      mentions={
        mentionSuggestions().length ? (
          <ComposerMenu label="Mention an Agent">
            <For each={mentionSuggestions()}>
              {(agent) => (
                <ComposerMenuItem type="button" onClick={() => insertMention(agent)}>
                  <AtSign aria-hidden="true" />
                  <span class="truncate">{agent.name}</span>
                </ComposerMenuItem>
              )}
            </For>
          </ComposerMenu>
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
                <div class="min-h-0 overflow-y-auto">
                  <For each={artifactRows()}>
                    {(entry) => {
                      const attached = () => attachmentIds().includes(entry.item().id)
                      const attachment = () => artifactAttachment(entry.item())
                      return (
                        <ComposerMenuItem
                          type="button"
                          aria-pressed={attached() ? 'true' : 'false'}
                          disabled={attachment().status !== 'ready'}
                          onClick={() =>
                            attached()
                              ? detach(entry.item().id)
                              : setAttachmentIds((ids) => [...ids, entry.item().id])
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
          <Show when={dictation()} keyed>
            {(current) => (
              <SourceDictationButton
                source={current}
                disabled={props.disabled || sending() || conversing()}
                onText={onDictationText}
                onFinal={onDictationFinal}
              />
            )}
          </Show>
          <Show when={conversation()} keyed>
            {(current) => (
              <VoiceConversationButton
                conversation={current}
                disabled={props.disabled || dictation().state() !== 'idle'}
              />
            )}
          </Show>
        </>
      }
      footer={props.footer}
    />
  )
}
