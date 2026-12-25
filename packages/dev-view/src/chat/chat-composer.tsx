import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js'
import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { type JSX } from '@solidjs/web'
import { ModelSelector } from '@adea-ai/ui/components/composites/model-selector'
import { PromptInputButton } from '@adea-ai/ui/components/composites/prompt-input'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Cpu, ListPlus, MapPin, Rocket, Sparkles, Square, Target } from '@lucide/solid'
import { defaultEffortLevel } from '@adea-ai/types'
import { HarnessMark } from '../harness-mark'
import { ComposerEffortPill, ComposerPill } from './composer-controls'
import { ChatInput } from './chat-input'
import { SourceDictationButton, type DictationSource } from '../dictation'

import type { ChatConversation } from './model'
import {
  afterRendererPaint,
  beginInitialReply,
  initialReplyAccepted,
  refuseInitialReply,
} from './model/renderer-first-reply'
import type { ChatUsageFigures } from './model/usage'
import { ChatUsage } from './chat-usage'
import type { ChatDraftValue } from './model'
import type { ChatDraftIdentity as ScopedChatDraftIdentity } from './draft'
import { chatComposerDisabledReason } from './composer-availability'
import { listenInsertFiles, listenInsertText } from '../insert-text'
import { createFocusKeeper } from '../focus-return'
import { createCurrentSignal } from '../current-signal'
import { ChatFollowUps, followUpsReady, type FollowUpsBinding } from './chat-follow-ups'
import { ChatSteers, type SteerBinding } from './chat-steer'
import {
  attachmentsVisible,
  ChatAttachButton,
  ChatAttachments,
  pastedImage,
  type AttachmentsBinding,
} from './chat-attachments'
import type { AttachmentFile } from './model'
import {
  chatDraftScopeKey,
  createChatSendRequests,
  expandChatDraftForSend,
  normalizeChatDraft,
  submitChatDraftSnapshot,
} from './draft'
import {
  composerHarnessModelChoice,
  composerHarnessModelId,
  composerHarnessModelSelectorOptions,
  composerHarnessOfProvider,
  composerModelChoice,
  composerModelSelectorOptions,
  composerModelSelectorValue,
  resolvedLocationLabel,
  resolveAndLaunchComposer,
  type ComposerCustomization,
  type ComposerDecisionConsumer,
  type ComposerMode,
  type DecisionPins,
} from './composer'

export type ChatInputAuthority = 'chat' | 'dev' | 'none'

export type ChatDraftIdentity = ScopedChatDraftIdentity

/**
 * Updates the canonical session draft. `expectedRevision` is supplied only
 * when an async send is completing; the host must reject the clear if another
 * composer has written a newer draft in the meantime.
 */
export type ChatDraftChange = (
  draft: ChatDraftValue,
  identity: ChatDraftIdentity,
  expectedRevision?: number
) => void

/** The queue refused a message and says why itself: the draft stays, and nothing more is shown. */
class QueueRefusal extends Error {}

export type ChatComposerProps = Readonly<{
  conversation: ChatConversation
  /** What the producer reported about the context window; absent draws no trigger. */
  usage?: ChatUsageFigures
  authority?: ChatInputAuthority
  connected?: boolean
  awaitingApproval?: boolean
  /** The session's harness runs in its terminal, so the composer has nothing to send through. */
  runsInTerminal?: boolean
  /** Chat types into the CLI in the session's terminal itself (Chat UI for any CLI). */
  drivesTerminal?: boolean
  /**
   * The live session's own controls (its model and reasoning level), drawn where a new session's
   * launch pins sit. Chat UI over a running harness passes them; the launch pins do not show then.
   */
  sessionControls?: JSX.Element
  /** The session's harness ended and a message starts it again (see `chatComposerDisabledReason`). */
  restartsOnSend?: boolean
  busy?: boolean
  onSend?: (text: string) => void | Promise<void>
  onSteer?: (text: string) => void | Promise<void>
  /**
   * The host's steer for the running turn (adea#451). With it, Steer says what will happen before
   * anything is sent (now, after this turn, or why not) and sends through it; the person's
   * corrections are drawn with the host's state for each.
   */
  steer?: SteerBinding
  onStop?: () => void | Promise<void>
  /**
   * The host's queued-message controller for this session generation. Absent, or until its
   * first read succeeds, the composer offers no Queue control and draws no queue.
   */
  followUps?: FollowUpsBinding
  /** The files staged for this conversation; the picker and chips appear only with a binding. */
  attachments?: AttachmentsBinding
  onDraftChange?: ChatDraftChange
  createPasteBlockId: () => string
  draftRevision?: number
  mode?: ComposerMode
  onModeChange?: (mode: ComposerMode) => void
  customization?: ComposerCustomization
  decisionRequest?: (input: {
    mode: ComposerMode
    objective: string
    explicitPins: DecisionPins
  }) => Parameters<ComposerDecisionConsumer['onResolved']>[1]
  decisionConsumer?: ComposerDecisionConsumer
  /**
   * Makes this composer's dictation (the shared microphone button); called once. What it hears
   * goes into the draft, at its end, for the person to send. Absent, the composer has no mic.
   */
  dictation?: () => DictationSource
}>

export { chatComposerDisabledReason } from './composer-availability'

/** A launch pin's menu: the default first, as the empty value, then the host's options. */
function pinOptions(
  options: readonly { id: string; label: string }[] | undefined,
  defaultLabel: string
) {
  return [
    { value: '', label: defaultLabel },
    ...(options ?? []).map((option) => ({
      value: option.id,
      label: option.label,
    })),
  ]
}

/**
 * The launch pins as Auto shows them: nothing pinned, so each pill reads as its default, and a pick
 * first switches to Customize (`customize`) so the pin it makes is the one the launch sends.
 */
function autoPins(
  customization: ComposerCustomization,
  customize: () => void
): ComposerCustomization {
  const thenChange = <Value,>(change: ((value: Value) => void) | undefined) =>
    change &&
    ((value: Value) => {
      customize()
      change(value)
    })
  return {
    ...customization,
    harnessId: undefined,
    modelId: undefined,
    // Auto sends no level, so the harness runs at its own default: the first harness offered, whose
    // levels `effortOptions` lists, not the generic middle level.
    effortId: defaultEffortLevel(
      customization.harnessOptions?.[0]?.id,
      (customization.effortOptions ?? []).map((option) => option.id)
    ),
    runtimeDefinitionId: undefined,
    onHarnessChange: thenChange(customization.onHarnessChange),
    onModelChange: thenChange(customization.onModelChange),
    onEffortChange: thenChange(customization.onEffortChange),
    onRuntimeChange: thenChange(customization.onRuntimeChange),
  }
}

/**
 * Whether the host's customization already names a harness, model or location: a pin the launch
 * sends. A reasoning level alone is not one; it follows the harness either way.
 */
function hasLaunchPick(customization: ComposerCustomization | undefined): boolean {
  return Boolean(
    customization?.harnessId || customization?.modelId || customization?.runtimeDefinitionId
  )
}

function sameDraft(left: ChatDraftValue, right: ChatDraftValue): boolean {
  return (
    left.text === right.text &&
    left.blocks.length === right.blocks.length &&
    left.blocks.every((block, index) => {
      const other = right.blocks[index]
      return (
        other?.id === block.id &&
        other.seq === block.seq &&
        other.lines === block.lines &&
        other.content === block.content
      )
    })
  )
}

export function ChatComposer(props: ChatComposerProps): JSX.Element {
  // The draft and mode start from the props as they are now; the effects below follow them.
  // The draft is a current signal: JSX reads the committed draft, while a handler (Send, Steer,
  // Queue, an "Add to agent" insert) reads the latest write, so a keystroke or an insert followed
  // by a submit in the same tick sends what was typed.
  const [draft, setDraft] = createCurrentSignal<ChatDraftValue>(
    untrack(() =>
      normalizeChatDraft({ text: props.conversation.draft, blocks: props.conversation.draftBlocks })
    )
  )
  const sendRequests = createChatSendRequests()
  const [sendRevision, setSendRevision] = createSignal(0)
  const [mode, setMode] = createSignal<ComposerMode>(untrack(() => props.mode ?? 'auto'))
  const [resolving, setResolving] = createSignal(false)
  const [resolutionStatus, setResolutionStatus] = createSignal<string>()
  const [sendStatus, setSendStatus] = createSignal<string>()
  let localDraftRevision = 0
  let mounted = true
  let latestDecisionRequestRevision = 0
  let previousDecisionIdentity: readonly unknown[] | undefined
  let previousSendIdentity: readonly unknown[] | undefined
  const currentSendKey = () =>
    [
      props.conversation.scope.accountId,
      props.conversation.scope.workspaceId,
      props.conversation.scope.runtimeNodeId,
      props.conversation.runtimeSessionId,
      props.conversation.generation,
    ].join('\u0000')
  const decisionContext = () => {
    const request = props.decisionRequest
    const consumer = props.decisionConsumer
    if (
      typeof request !== 'function' ||
      typeof consumer?.client?.resolve !== 'function' ||
      typeof consumer.onResolved !== 'function'
    )
      return undefined
    return { request, consumer }
  }
  const decisionReady = () => decisionContext() !== undefined
  // The selector's options, built once per change: ModelSelector finds the selected option in one
  // read and groups the list in another, so a fresh array per read loses the selected model's tab
  // and the mark its trigger draws.
  const modelSelectorOptions = createMemo(() =>
    composerModelSelectorOptions(props.customization?.modelOptions ?? [])
  )
  const harnessModelSelectorOptions = createMemo(() =>
    composerHarnessModelSelectorOptions(props.customization?.harnessModels ?? [])
  )
  const currentDecisionIdentity = () => {
    const consumer = props.decisionConsumer
    return [
      props.decisionRequest,
      consumer,
      consumer?.client,
      consumer?.client?.resolve,
      consumer?.onResolved,
      consumer?.onOutcome,
      props.conversation.scope.accountId,
      props.conversation.scope.workspaceId,
      props.conversation.scope.runtimeNodeId,
      props.conversation.runtimeSessionId,
      props.conversation.generation,
      props.conversation.projectId,
      props.conversation.repoId,
      props.conversation.worktreeId,
      props.authority,
    ] as const
  }
  // The epochs are derived: each one moves when its identity changes, so every reader in a frame
  // sees the epoch of that frame's identity (they were bumped by a computed before Solid 2).
  const decisionEpoch = createMemo<number>((epoch = 0) => {
    const identity = currentDecisionIdentity()
    const changed =
      previousDecisionIdentity === undefined ||
      identity.length !== previousDecisionIdentity.length ||
      identity.some((value, index) => !Object.is(value, previousDecisionIdentity?.[index]))
    if (!changed) return epoch
    if (previousDecisionIdentity !== undefined) latestDecisionRequestRevision += 1
    previousDecisionIdentity = identity
    return epoch + 1
  })
  const sendContextEpoch = createMemo<number>((epoch = 0) => {
    const identity = [currentSendKey()] as const
    if (
      previousSendIdentity !== undefined &&
      identity.every((value, index) => Object.is(value, previousSendIdentity?.[index]))
    )
      return epoch
    const next = previousSendIdentity === undefined ? epoch : epoch + 1
    previousSendIdentity = identity
    return next
  })
  onCleanup(() => {
    mounted = false
    latestDecisionRequestRevision += 1
  })
  const currentDraftKey = () =>
    `${chatDraftScopeKey(props.conversation.scope)}:${props.conversation.runtimeSessionId}:${props.conversation.generation}`
  let observedDraftKey: string | undefined
  let observedExternalDraft: ChatDraftValue | undefined
  createEffect(
    () => ({
      key: currentDraftKey(),
      draft: normalizeChatDraft({
        text: props.conversation.draft,
        blocks: props.conversation.draftBlocks,
      }),
    }),
    ({ key, draft: hostDraft }) => {
      const keyChanged = key !== observedDraftKey
      // A host write can land a flush after the local edit that caused it. Only
      // the host's value (or a new session generation) replaces the local draft,
      // never a stale copy of the same value the composer already has.
      const externalChanged =
        observedExternalDraft === undefined || !sameDraft(observedExternalDraft, hostDraft)
      observedDraftKey = key
      if (!keyChanged && !externalChanged) return
      observedExternalDraft = hostDraft
      setDraft(hostDraft)
    }
  )
  let observedDecisionEpoch: number | undefined
  createEffect(
    () => {
      const ready = decisionReady()
      // Not ready means Auto: while not ready the mode is followed, so a later pick is undone too.
      return { epoch: decisionEpoch(), ready, mode: ready ? undefined : mode() }
    },
    ({ epoch, ready, mode: currentMode }) => {
      if (observedDecisionEpoch !== undefined && observedDecisionEpoch !== epoch) {
        setResolving(false)
        setResolutionStatus(undefined)
      }
      observedDecisionEpoch = epoch
      if (ready) return
      if (currentMode !== 'auto') {
        setMode('auto')
        props.onModeChange?.('auto')
      }
      setResolutionStatus(undefined)
    }
  )
  let observedSendContextEpoch: number | undefined
  createEffect(sendContextEpoch, (epoch) => {
    if (observedSendContextEpoch !== undefined && observedSendContextEpoch !== epoch)
      setSendStatus(undefined)
    observedSendContextEpoch = epoch
  })
  const authority = () => props.authority ?? 'chat'
  const sending = () => {
    void sendRevision()
    return sendRequests.isPending(currentSendKey())
  }
  const connected = () => props.connected ?? true
  const disabledReason = () =>
    chatComposerDisabledReason({
      conversation: props.conversation,
      authority: authority(),
      connected: connected(),
      awaitingApproval: props.awaitingApproval ?? false,
      runsInTerminal: props.runsInTerminal ?? false,
      drivesTerminal: props.drivesTerminal ?? false,
      restartsOnSend: props.restartsOnSend ?? false,
    })
  const disabled = () => disabledReason() !== undefined || sending()
  const steerUnavailable = () =>
    props.steer ? !props.steer.available() : typeof props.onSteer !== 'function'
  const steerTooltip = () =>
    props.steer
      ? props.steer.offer()
      : steerUnavailable()
        ? 'Steer is unavailable on this host.'
        : 'Steer: act on this now'
  const stopUnavailable = () => typeof props.onStop !== 'function'
  const selectMode = (next: ComposerMode) => {
    setMode(next)
    setResolutionStatus(undefined)
    props.onModeChange?.(next)
  }
  /**
   * The launch's mode. There is no Auto/Customize pill (the bar matches Agent view's), so a pick
   * the host already holds (the last one made on this device) launches as Customize, as a pick
   * made in the bar does.
   */
  const launchMode = (): ComposerMode =>
    mode() === 'customize' || hasLaunchPick(props.customization) ? 'customize' : 'auto'
  /** The pins the bar draws: always shown, as defaults in Auto, where a pick turns on Customize. */
  const shownPins = createMemo(() => {
    const customization = props.customization
    if (!customization || launchMode() === 'customize') return customization
    return autoPins(customization, () => selectMode('customize'))
  })
  const resolve = async () => {
    const context = decisionContext()
    if (!context) {
      setResolutionStatus('Control Plane not connected.')
      return
    }
    if (draft().text.trim().length === 0) {
      setResolutionStatus('A launch objective is required.')
      return
    }
    const requestRevision = ++latestDecisionRequestRevision
    const contextEpoch = decisionEpoch()
    const identity = currentDecisionIdentity()
    const isCurrent = () => {
      const currentContext = decisionContext()
      const currentIdentity = currentDecisionIdentity()
      return (
        mounted &&
        requestRevision === latestDecisionRequestRevision &&
        contextEpoch === decisionEpoch() &&
        currentContext?.request === context.request &&
        currentContext.consumer === context.consumer &&
        identity.length === currentIdentity.length &&
        identity.every((value, index) => Object.is(value, currentIdentity[index]))
      )
    }
    setResolving(true)
    setResolutionStatus(undefined)
    const timingScope = props.conversation.scope
    let timingRequest: string | undefined
    try {
      const objective = expandChatDraftForSend(draft())
      const explicitPins: DecisionPins =
        launchMode() === 'customize'
          ? {
              ...(props.customization?.harnessId
                ? { harness: { harnessId: props.customization.harnessId } }
                : {}),
              ...(props.customization?.modelId
                ? { model: { modelId: props.customization.modelId } }
                : {}),
              ...(props.customization?.runtimeDefinitionId
                ? { runtime: { runtimeDefinitionId: props.customization.runtimeDefinitionId } }
                : {}),
            }
          : {}
      const request = context.request({ mode: launchMode(), objective, explicitPins })
      if (!isCurrent()) return
      timingRequest = request.requestId
      const timingKey = beginInitialReply(timingScope, timingRequest)
      afterRendererPaint(() => {
        if (isCurrent() && document.visibilityState === 'visible') initialReplyAccepted(timingKey)
      })
      const guardedConsumer: ComposerDecisionConsumer = {
        client: {
          resolve: (decisionRequest) => {
            if (!isCurrent()) throw new Error('Decision request is no longer current.')
            return context.consumer.client.resolve(decisionRequest)
          },
        },
        onOutcome: (outcome) => {
          if (isCurrent()) context.consumer.onOutcome?.(outcome)
        },
        onResolved: async (resolution, decisionRequest) => {
          if (!isCurrent()) return
          await context.consumer.onResolved(resolution, decisionRequest)
        },
      }
      const outcome = await resolveAndLaunchComposer(guardedConsumer, request)
      if (outcome.kind !== 'resolved' || !isCurrent())
        refuseInitialReply(timingScope, timingRequest)
      if (!isCurrent()) return
      if (outcome.kind === 'resolved') {
        // Which location actually runs is the resolution's answer, not the
        // user's request: show it rather than implying the pin was honoured by
        // construction (#37/#186).
        setResolutionStatus(undefined)
        notifySuccess('Launch decision received.', {
          key: 'chat-composer-resolution-received',
          description: `Running on ${resolvedLocationLabel(outcome.resolution)}`,
        })
      } else setResolutionStatus(outcome.message)
    } catch (error) {
      if (timingRequest) refuseInitialReply(timingScope, timingRequest)
      if (isCurrent())
        setResolutionStatus(
          error instanceof Error ? error.message : 'Decision layer is unavailable.'
        )
    } finally {
      if (mounted && requestRevision === latestDecisionRequestRevision) setResolving(false)
    }
  }
  // Queueing resolves to false when the host or a local limit refused it; the draft then stays
  // as typed. The queue shows the reason it gave (`ChatFollowUps`), so only a refusal without one
  // is worded here.
  const queueMessage = (): ((text: string) => Promise<void>) | undefined => {
    const binding = props.followUps
    if (!binding || !followUpsReady(binding)) return undefined
    return async (text) => {
      if (await binding.enqueue(text)) return
      throw binding.view().notice ? new QueueRefusal() : new Error('Message could not be queued.')
    }
  }
  const queueUnavailable = () => !followUpsReady(props.followUps)
  const submit = async (input: {
    text: string
    blocks: ChatDraftValue['blocks']
    action: 'send' | 'steer' | 'queue'
  }) => {
    const submitMode = input.action
    const submittedDraft = normalizeChatDraft({ text: input.text, blocks: input.blocks })
    const deliver =
      submitMode === 'queue'
        ? queueMessage()
        : submitMode === 'steer'
          ? (props.steer?.send ?? props.onSteer)
          : props.onSend
    if (disabled() || submittedDraft.text.trim().length === 0 || !deliver) return
    const submittedSendContextEpoch = sendContextEpoch()
    const isCurrentSend = () => mounted && submittedSendContextEpoch === sendContextEpoch()
    setSendStatus(undefined)
    const submittedIdentity: ChatDraftIdentity = {
      runtimeSessionId: props.conversation.runtimeSessionId,
      generation: props.conversation.generation,
      scopeKey: chatDraftScopeKey(props.conversation.scope),
    }
    const submittedDraftRevision = props.draftRevision ?? 0
    const submittedLocalDraftRevision = localDraftRevision
    const changeHostDraft = props.onDraftChange
    const finishSend = sendRequests.begin(currentSendKey())
    setSendRevision((revision) => revision + 1)
    const submitted = {
      identity: submittedIdentity,
      hostRevision: submittedDraftRevision,
      localRevision: submittedLocalDraftRevision,
    }
    try {
      await submitChatDraftSnapshot({
        draft: submittedDraft,
        submitted,
        current: () => ({
          identity: {
            runtimeSessionId: props.conversation.runtimeSessionId,
            generation: props.conversation.generation,
            scopeKey: chatDraftScopeKey(props.conversation.scope),
          },
          hostRevision: props.draftRevision ?? 0,
          localRevision: localDraftRevision,
        }),
        deliver,
        clear: () => {
          if (!isCurrentSend()) return
          const empty: ChatDraftValue = { text: '', blocks: [] }
          setDraft(empty)
          props.onDraftChange?.(empty, submittedIdentity, submittedDraftRevision)
        },
      })
      // The message went, but this composer made way for another session, or for the generation
      // the message itself started. Its host still holds the sent text: clear it there, unless
      // it was edited since (the revision), or it would come back and be sent again.
      if (!isCurrentSend()) {
        const shown = untrack(() => props.conversation)
        const restarted =
          shown.runtimeSessionId === submittedIdentity.runtimeSessionId &&
          chatDraftScopeKey(shown.scope) === submittedIdentity.scopeKey
        changeHostDraft?.(
          { text: '', blocks: [] },
          restarted ? { ...submittedIdentity, generation: shown.generation } : submittedIdentity,
          submittedDraftRevision
        )
      }
    } catch (error) {
      if (isCurrentSend() && !(error instanceof QueueRefusal))
        setSendStatus(error instanceof Error ? error.message : 'Message could not be sent.')
    } finally {
      finishSend()
      if (mounted) setSendRevision((revision) => revision + 1)
    }
  }

  function changeDraft(nextDraft: Parameters<typeof normalizeChatDraft>[0]): void {
    const normalized = normalizeChatDraft(nextDraft)
    localDraftRevision += 1
    setDraft(normalized)
    props.onDraftChange?.(normalized, {
      runtimeSessionId: props.conversation.runtimeSessionId,
      generation: props.conversation.generation,
      scopeKey: chatDraftScopeKey(props.conversation.scope),
    })
  }

  /** "Add to agent" from Files: the mention goes at the end of the draft, on its own word. */
  function insertFromWorkspace(section: HTMLElement, text: string): void {
    if (disabledReason() !== undefined || sending()) return
    const current = draft()
    const separator = current.text.length === 0 || /\s$/.test(current.text) ? '' : ' '
    changeDraft({ text: `${current.text}${separator}${text}`, blocks: current.blocks })
    const input = section.querySelector<HTMLTextAreaElement>('textarea')
    if (!input) return
    input.focus()
    const end = input.value.length
    input.setSelectionRange(end, end)
  }

  /**
   * "Send to chat" from the browser: the files join this conversation's tray, and the field takes
   * focus so the person can say what to do with them.
   */
  async function insertFiles(
    section: HTMLElement,
    files: readonly AttachmentFile[]
  ): Promise<string | undefined> {
    const binding = props.attachments
    if (!binding) return 'This chat cannot take files.'
    if (disabledReason() !== undefined) return disabledReason()
    const refusal = await binding.pick(files)
    section.querySelector<HTMLTextAreaElement>('textarea')?.focus()
    return refusal
  }

  /** An image pasted into the composer is attached like one chosen from the picker. */
  function pasteFiles(event: ClipboardEvent): void {
    const binding = props.attachments
    if (!binding || disabledReason() !== undefined) return
    const images = Array.from(event.clipboardData?.files ?? []).filter((file) =>
      /^image\/(?:png|jpeg|webp)$/.test(file.type)
    )
    if (images.length === 0) return
    // Cells, slides and text copied in Office also carry a picture of themselves: the text is meant.
    // A picture copied from a page comes with no plain text, a picture file with its name only.
    if (
      event.clipboardData?.getData('text/plain').trim() &&
      event.clipboardData.getData('text/html')
    )
      return
    event.preventDefault()
    void binding.pick(images.map((file, index) => pastedImage(file, index)))
  }

  const dictation = props.dictation?.()
  let composerSection: HTMLElement | undefined

  // A ref cannot register a cleanup in Solid 2; the listener goes with the component.
  let stopInsertText: (() => void) | undefined
  let stopInsertFiles: (() => void) | undefined
  onCleanup(() => {
    stopInsertText?.()
    stopInsertFiles?.()
  })
  createNoticeToast(() => (decisionReady() ? resolutionStatus() : undefined), {
    key: 'chat-composer-resolution',
  })
  createNoticeToast(sendStatus, { key: 'chat-composer-send' })
  // Stop, Steer and Queue go when the work ends, and a removed file's or queued message's button goes
  // with it.
  const place = createFocusKeeper(() => composerSection?.querySelector('textarea')?.focus())
  createEffect(
    () => ({
      working: props.followUps?.view().pending !== undefined,
      changed: [props.busy, props.attachments?.view().items, props.steer?.view()],
    }),
    ({ working }) => place.settle(working)
  )
  return (
    <ChatInput
      label="Chat composer"
      class="border-t border-border bg-background px-4 py-3"
      dataset={{
        'data-chat-composer': '',
        'data-insert-text': '',
        'data-insert-files': props.attachments ? '' : undefined,
      }}
      ref={(element) => {
        composerSection = element
        place.watch(element)
        stopInsertText = listenInsertText(element, (text) => insertFromWorkspace(element, text))
        stopInsertFiles = listenInsertFiles(element, (files) => insertFiles(element, files))
      }}
      onPaste={pasteFiles}
      value={draft().text}
      pasteTokens={{
        blocks: draft().blocks,
        createBlockId: props.createPasteBlockId,
        onChange: changeDraft,
      }}
      onSubmit={submit}
      resetKey={currentDraftKey()}
      disabled={disabledReason() !== undefined}
      readOnly={sending()}
      inputLabel="Message runtime"
      placeholder={disabledReason() ?? 'Type something...'}
      {...(disabledReason() ? { inputDescription: disabledReason() } : {})}
      sendableActions={{
        send: typeof props.onSend === 'function' && draft().text.trim().length > 0,
      }}
      followUps={
        <>
          <Show when={props.steer}>{(binding) => <ChatSteers binding={binding()} />}</Show>
          <Show when={props.followUps}>{(binding) => <ChatFollowUps binding={binding()} />}</Show>
        </>
      }
      attachments={
        <Show when={attachmentsVisible(props.attachments) ? props.attachments : undefined}>
          {(binding) => <ChatAttachments binding={binding()} />}
        </Show>
      }
      leadingActions={
        <>
          <Show when={props.attachments}>
            {(binding) => (
              <ChatAttachButton binding={binding()} disabled={disabledReason() !== undefined} />
            )}
          </Show>
          {props.sessionControls}
          {/* Resolve & launch asks the Control Plane to pick a harness, model and machine for a NEW
              launch: a live session already runs one, so its composer shows that session's own
              pills instead. */}
          <Show when={decisionReady() && !props.sessionControls}>
            {/* The launch pins are the bar's pills, as Agent view's composer draws its machine,
                model and reasoning pills: no agent-profile or Auto/Customize pill of their own. A
                pick turns on Customize, so the launch sends it. */}
            <Show when={shownPins()}>
              {(customization) => (
                <div
                  class="flex min-w-0 items-center gap-0.5"
                  role="group"
                  aria-label="Launch pins"
                  data-composer-pins=""
                >
                  <Show
                    when={(customization().harnessModels ?? []).length > 0}
                    fallback={
                      <>
                        <ComposerPill
                          label="Harness"
                          icon={<Cpu aria-hidden="true" />}
                          value={customization().harnessId ?? ''}
                          options={pinOptions(
                            customization().harnessOptions,
                            'Control Plane default'
                          )}
                          onChange={(value) => customization().onHarnessChange?.(value)}
                        />
                        <ModelSelector
                          label="Model"
                          providerIcon={() => <Sparkles class="size-4" aria-hidden="true" />}
                          models={modelSelectorOptions()}
                          value={composerModelSelectorValue(customization().modelId)}
                          // Always searchable: the list is the host's, and its length is not ours to assume.
                          searchThreshold={0}
                          onChange={
                            customization().onModelChange
                              ? (id) => {
                                  const choice = composerModelChoice(
                                    customization().modelOptions,
                                    id
                                  )
                                  if (choice !== undefined) customization().onModelChange?.(choice)
                                }
                              : undefined
                          }
                        />
                      </>
                    }
                  >
                    {/* One selector for both pins: a tab per harness, then a search box and that
                        harness's models. Reasoning stays its own control beside it. */}
                    <ModelSelector
                      label="Model"
                      layout="tabs"
                      providerIcon={(provider) => {
                        const harnessId = composerHarnessOfProvider(
                          customization().harnessModels ?? [],
                          provider
                        )
                        return harnessId ? (
                          <HarnessMark harnessId={harnessId} name={provider} class="size-4" />
                        ) : (
                          <Sparkles class="size-4" aria-hidden="true" />
                        )
                      }}
                      models={harnessModelSelectorOptions()}
                      value={composerHarnessModelId(
                        customization().harnessId,
                        customization().modelId
                      )}
                      onChange={(id) => {
                        const choice = composerHarnessModelChoice(
                          customization().harnessModels ?? [],
                          id
                        )
                        if (choice === undefined) return
                        const sameHarness = choice.harnessId === (customization().harnessId ?? '')
                        // A model belongs to one harness: a new harness first, then its model.
                        if (!sameHarness) customization().onHarnessChange?.(choice.harnessId)
                        if (sameHarness || choice.modelId !== '')
                          customization().onModelChange?.(choice.modelId)
                      }}
                    />
                  </Show>
                  {/* Always a real level: the pick, else the harness's own default, pre-selected. */}
                  <ComposerEffortPill
                    options={customization().effortOptions ?? []}
                    value={
                      customization().effortId ??
                      defaultEffortLevel(
                        customization().harnessId,
                        (customization().effortOptions ?? []).map((option) => option.id)
                      )
                    }
                    onChange={(level) => customization().onEffortChange?.(level)}
                  />
                  <Show when={(customization().runtimeOptions ?? []).length > 0}>
                    <ComposerPill
                      label="Location"
                      icon={<MapPin aria-hidden="true" />}
                      value={customization().runtimeDefinitionId ?? ''}
                      options={pinOptions(customization().runtimeOptions, 'Control Plane default')}
                      onChange={(value) => customization().onRuntimeChange?.(value)}
                    />
                  </Show>
                </div>
              )}
            </Show>
            <PromptInputButton
              aria-label="Resolve & launch"
              aria-busy={resolving() ? 'true' : undefined}
              tooltip="Resolve & launch"
              disabled={disabled() || resolving() || draft().text.trim().length === 0}
              onClick={() => void resolve()}
            >
              <Show when={resolving()} fallback={<Rocket />}>
                <Spinner size="inline" label={false} />
              </Show>
            </PromptInputButton>
          </Show>
        </>
      }
      trailingActions={
        <>
          <Show when={props.usage}>{(usage) => <ChatUsage usage={usage()} />}</Show>
          <Show when={props.busy}>
            <PromptInputButton
              aria-label="Stop"
              tooltip="Stop"
              disabled={disabled() || stopUnavailable()}
              onClick={() => props.onStop?.()}
            >
              <Square class="fill-current" />
            </PromptInputButton>
            <PromptInputButton
              aria-label="Steer"
              tooltip={steerTooltip()}
              disabled={disabled() || steerUnavailable() || draft().text.trim().length === 0}
              onClick={() =>
                void submit({ text: draft().text, blocks: draft().blocks, action: 'steer' })
              }
            >
              <Target />
            </PromptInputButton>
            <Show when={!queueUnavailable()}>
              <PromptInputButton
                aria-label="Queue"
                tooltip="Queue: run after the current work"
                disabled={disabled() || draft().text.trim().length === 0}
                onClick={() =>
                  void submit({ text: draft().text, blocks: draft().blocks, action: 'queue' })
                }
              >
                <ListPlus />
              </PromptInputButton>
            </Show>
          </Show>
          {/* Beside send, as in the Agent composer. */}
          <Show when={dictation}>
            {(source) => (
              <SourceDictationButton
                source={source()}
                disabled={disabled()}
                target={`${chatDraftScopeKey(props.conversation.scope)}:${props.conversation.runtimeSessionId}`}
                onDictated={(text) => {
                  if (composerSection) insertFromWorkspace(composerSection, text)
                }}
              />
            )}
          </Show>
        </>
      }
    />
  )
}
