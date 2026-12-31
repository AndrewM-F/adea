import type {
  AgentSummary,
  ArtifactSummary,
  ChannelSummary,
  OpenedMessage,
  TaskSummary,
} from '@adea-ai/types'
import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import {
  settledConversationPage,
  useArtifactBackfill,
  useArtifactOlderPages,
  useBoundMessageSend,
  useFetchMessagePage,
  useMessageListQuery,
  usePrefetchThreadMessages,
  retryWorkspaceEventStream,
  workspaceEventStreamStatus,
} from '@adea-ai/data'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import type { ChatHistoryRailItem } from '@adea-ai/dev-view/chat/chat-history-rail'
import { CHAT_INPUT_FRAME_CLASS } from '@adea-ai/dev-view/chat/chat-input'
import { Download, Info, MailCheck, Search, Share2, UserPlus, Users } from '@lucide/solid'
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { Portal, type JSX } from '@solidjs/web'

import type { ConversationReadingPosition } from '@adea-ai/ui/components/conversation'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { MessageScroller } from '@adea-ai/app-ui/components/message-scroller'
import { createNoticeToast, notifyError } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ConversationPane, MessageDayDivider } from '@adea-ai/ui/components/conversation'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { focusDropped, keepFocusWithin } from './keep-focus'
import { createClientRequestId, leadRequestedChoicesKey } from './request-id'
import { agentMemoryService } from './agent-memory-service'
import type { LeadRequestedChoices } from './lead-model-request'
import { octyDefaultPayer } from './octy-payer'
import { keyedRows } from './keyed-rows'
import {
  canAddPeopleToConversation,
  isExternalAgentConversation,
  isWorkspaceLeadConversation,
  messageSubmissionOutcome,
} from './lead-conversation-model'
import { conversationHistoryRailItems } from './conversation-history-rail'
import {
  composerFailureMessage,
  draftWithoutSent,
  messageAlreadyArrived,
  MessageComposer,
  WorkspaceSwitchedError,
  type ComposerSubmission,
  type ComposerSubmissionOutcome,
} from './message-composer'
import { forgetPrivateBodies, MessageRow, scrollToSearchHit } from './message-row'
import {
  bodiesOpened,
  boundTranscriptCache,
  createTranscriptDays,
  isUnopened,
  retainedHistory,
  sameShownMessage,
  SEARCH_HIT_PAGES,
  type TranscriptHistory,
  withOlderPage,
  withoutUnlisted,
  withTailPage,
} from './transcript-history'
import { leadAttempts } from './composer-keep'
import {
  createComposerSubmissionIdentity,
  submissionIdentity,
  unpreparedTurns,
} from './composer-submission-identity'
import { createRowSizeMemory, type RowSizes } from './row-size-memory'
import { createTranscriptWindow } from './transcript-window'
import { shownInTranscript } from './octy-proactive-model'
import { messageThreadHost } from './message-thread-host'
import {
  MachineApprovalReviewButton,
  MachineStatusNotice,
  WorkspaceMachinePicker,
  type MachineApprovalReview,
} from './machine-picker'
import { machineSelection } from './machine-selection'
import { WorkspaceError } from './workspace-states'
import { agentAvatarSrc } from './agent-avatars'
import type { ExternalAgentWaiting } from './external-agent-waiting'
import { conversationConnection, ConversationConnectionNotice } from './conversation-connection'

const CHAT_HISTORY_RAIL_MIN_ITEMS = 2
// Set on the scroller's own content, not on a box around the rows: the scroller tells an added row
// from the reader scrolling by its content's last child, so the rows must be its direct children.
const CHAT_HISTORY_RAIL_GUTTER =
  '@min-[26rem]/chat-thread:[&_[data-slot=conversation-content]]:ps-8'

const ChatHistoryRail = lazy(() =>
  import('./chat-deferred-panels').then((module) => ({
    default: module.ChatHistoryRail,
  }))
)
// Start loading the rail with the conversation, as its own lazy chunk did before it shared a
// module with the thread panel, so it is drawn as soon as the transcript has enough messages.
void ChatHistoryRail.preload()
// The thread panel and its frame load when a thread is first opened, not with the conversation.
const ConversationThread = lazy(() =>
  import('./chat-deferred-panels').then((module) => ({ default: module.ConversationThread }))
)
const ExternalAgentChatStatus = lazy(() =>
  import('./external-agent-chat').then((module) => ({ default: module.ExternalAgentChatStatus }))
)
const ExternalAgentWaitingRow = lazy(() =>
  import('./external-agent-waiting').then((module) => ({
    default: module.ExternalAgentWaitingRow,
  }))
)
const LeadTurnControls = lazy(() =>
  import('./lead-chat').then((module) => ({ default: module.LeadTurnControls }))
)
const AgentMemoryReviewCard = lazy(() =>
  import('./agent-memory-review-card').then((module) => ({
    default: module.AgentMemoryReviewCard,
  }))
)
const LeadTurnModelChoices = lazy(() =>
  import('./lead-chat').then((module) => ({ default: module.LeadTurnModelChoices }))
)
const LeadTurnSetupLine = lazy(() =>
  import('./lead-chat').then((module) => ({ default: module.LeadTurnSetupLine }))
)
const LeadAgentStatus = lazy(() =>
  import('./lead-chat').then((module) => ({ default: module.LeadAgentStatus }))
)
const loadGroupAddressing = () => import('./group-addressing')
const GroupAddressingController = lazy(() =>
  loadGroupAddressing().then((module) => ({ default: module.GroupAddressingController }))
)
const GroupRecipientPicker = lazy(() =>
  loadGroupAddressing().then((module) => ({ default: module.GroupRecipientPicker }))
)
const GroupRoster = lazy(() =>
  loadGroupAddressing().then((module) => ({ default: module.GroupRoster }))
)
const MessageTurns = lazy(() =>
  loadGroupAddressing().then((module) => ({ default: module.MessageTurns }))
)
// Guest links (adea#409) load their dialog only once the owner opens it.
const GuestShareDialog = lazy(
  () => import('./guest-share-dialog').then((module) => ({ default: module.GuestShareDialog })),
  { dismiss: (props) => props.onClose() }
)
/** Whether each workspace's relay answers guest links: asked once per workspace per session. */
const guestSharesOn = new Map<string, Promise<boolean>>()
// Adding people to a direct conversation loads its picker only once someone opens it.
const DirectConversationAddPeople = lazy(
  () =>
    import('./direct-conversation-add-people').then((module) => ({
      default: module.DirectConversationAddPeople,
    })),
  { dismiss: (props) => props.onClose() }
)
import { recipientsSubmissionContext } from './recipients-submission-context'
import type { GroupAddressing } from './group-addressing'
import { answersOutOfOrder } from './group-answers'
import {
  draftMentions,
  groupAddressedAgentIds,
  groupMentionAgents,
  groupMessageFields,
  mentionRefs,
} from './group-mentions'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { PrivateContentResolver } from './platform'
import { AgentStatusBadge } from './agent-status'
import {
  ConversationHeader,
  type ConversationHeaderOption,
  ConversationOptions,
} from './conversation-header'
import { AVATAR_GROUP_MIN, ConversationPeople, peopleForConversation } from './conversation-people'
import { DEFAULT_DIRECT_TITLE } from './workspace-model'
import { useViewActive } from './view-active'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { deviceDateFormat } from './device-date-format'

/**
 * Merged transcripts per channel, kept across selection changes so revisiting
 * a conversation renders its last-known history immediately while the refetch
 * merges fresher pages in. Scroll position rides along in the same entry so
 * revisit restores where the user left off, together with the rows' measured
 * sizes: the offset is only the reader's place in the layout it was read from,
 * so the rebuilt rows reserve the sizes they had rather than an estimate.
 * Bounded: the least recently touched channel drops out once the map outgrows
 * the working set a user realistically flips between, or once the channels
 * together hold more messages than a newest page each. An entry keeps only its
 * mounted rows and newest page; older pages the reader scrolled through load
 * again if they scroll back to them.
 */
const transcriptCache = new Map<
  string,
  {
    workspaceId: string
    audienceEpoch: number
    /** The account that read it: a later account in this window starts from its own reads. */
    viewer: string | undefined
    messages: readonly OpenedMessage[]
    olderBefore?: number
    readingPosition: ConversationReadingPosition
    rowSizes: RowSizes
    /** How many of the newest rows were mounted, so a restored position has the layout it was read in. */
    shownRows: number
    /** How many of those, from the oldest down, reach past what the reader had in view. */
    placeRows: number
  }
>()
/** The account whose messages this window last showed. */
let windowViewer: string | undefined
const TRANSCRIPT_CACHE_LIMIT = 12
/** The newest page, as the tail query reads it. */
const TRANSCRIPT_PAGE_MESSAGES = 100
/** Messages all cached channels hold between them: a newest page each. */
const TRANSCRIPT_CACHE_MESSAGES = TRANSCRIPT_CACHE_LIMIT * TRANSCRIPT_PAGE_MESSAGES
/** Rows mounted when a conversation opens at its newest message: more than a tall window shows. */
const TRANSCRIPT_INITIAL_ROWS = 24
/** What is mounted at once below a restored reading position, in px: well past a tall window. */
const TRANSCRIPT_PLACE_BELOW = 4_000
/** The 6rem the shared Message reserves for a row never drawn, in px. */
const TRANSCRIPT_ROW_RESERVE = 96
/** Rows mounted per frame below a restored place: few, so the reader can scroll meanwhile. */
const TRANSCRIPT_FILL_ROWS = 8
/** Loaded rows mounted per step as the reader scrolls up. */
const TRANSCRIPT_REVEAL_ROWS = 20

function rememberTranscript(
  workspaceId: string,
  audienceEpoch: number,
  viewer: string | undefined,
  channelId: string,
  history: TranscriptHistory,
  oldestShownSequence: number | undefined,
  readingPosition: ConversationReadingPosition,
  rowSizes: RowSizes,
  shownRows: number,
  placeRows: number
) {
  // The epoch as it is now: a check, not a subscription.
  const currentEpoch = untrack(
    () => workspaceStore.getState().conversationAudienceEpochs[workspaceId] ?? 0
  )
  if (currentEpoch !== audienceEpoch) return
  const key = `${workspaceId}:${channelId}`
  const { messages, olderBefore } = retainedHistory(
    history,
    oldestShownSequence,
    TRANSCRIPT_PAGE_MESSAGES
  )
  transcriptCache.delete(key)
  transcriptCache.set(key, {
    workspaceId,
    audienceEpoch,
    viewer,
    messages,
    olderBefore,
    readingPosition,
    rowSizes,
    shownRows,
    placeRows,
  })
  boundTranscriptCache(transcriptCache, key, {
    entries: TRANSCRIPT_CACHE_LIMIT,
    messages: TRANSCRIPT_CACHE_MESSAGES,
  })
}

function cachedTranscript(
  workspaceId: string,
  audienceEpoch: number,
  viewer: string | undefined,
  channelId: string
) {
  const cached = transcriptCache.get(`${workspaceId}:${channelId}`)
  return cached?.audienceEpoch === audienceEpoch && cached.viewer === viewer ? cached : undefined
}

const dayFormatter = deviceDateFormat('transcript-day', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
})

/** How far this device's clock may run ahead of the server's when matching a message being sent. */
const SEND_CLOCK_SKEW_MS = 60_000

/** How long voice mode waits for an Agent's reply before it stops waiting. */
const VOICE_REPLY_TIMEOUT_MS = 5 * 60_000

/**
 * Clears a draft whose message was sent from it, once the person has moved on: only the text that
 * was sent goes, anything written there since stays. Left there, it would be sent twice.
 */
function clearSentDraft(draftKey: string, bodyText: string): void {
  const store = workspaceStore.getState()
  const rest = draftWithoutSent(store.drafts[draftKey] ?? '', bodyText)
  if (rest !== undefined) store.setDraft(draftKey, rest)
}

export { LeadApprovalAuthorityProvider } from './lead-approval-authority'

/** How long rows that are not news take to land, before new messages are announced again. */
const TRANSCRIPT_QUIET_MS = 1_000

/** One notice for the read marks a person asks for: a later failure replaces the one shown. */
const READ_MARK_NOTICE = 'read-mark-failed'

/** What stays picked for the next message: its models. Who pays is the setting's to say each time. */
const picksOf = ({ payer: _payer, ...picks }: LeadRequestedChoices): LeadRequestedChoices => picks

export function ConversationSurface(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  channel?: ChannelSummary
  client: AgentHqApiClient
  /** The signed-in user; only the person who addressed a turn is offered its cancel action. */
  currentUserId?: string
  draft: string
  /**
   * The first message of a conversation just started from New conversation. It is sent once, through
   * the same path as a typed message, when its conversation is the one shown; a send that fails leaves
   * the text in this conversation's draft.
   */
  initialSubmission?: Readonly<{
    channelId: string
    requestedChoices?: LeadRequestedChoices
    submission: ComposerSubmission
    /** It was sent from the keyboard: this conversation's message box takes over the focus. */
    fromKeyboard?: boolean
  }>
  /** Called when the initial submission has been taken, so the host does not hand it over twice. */
  onInitialSubmissionTaken?: (channelId: string) => void
  /**
   * This conversation's opening message, sent but not acknowledged. The host keeps it beyond this
   * view's lifetime, so sending the same text again reuses its key and attachments.
   */
  retainedSubmission?: ComposerSubmission
  /** Called once the opening message (first send or a retry) is acknowledged. */
  onSubmissionSettled?: (channelId: string) => void
  /**
   * Called when the opening message's first send fails or loses its answer. A host that keeps it and
   * sends it again itself answers true, and the composer says nothing.
   */
  onInitialSubmissionFailed?: (channelId: string, error?: unknown) => boolean | void
  /**
   * Asked before a typed message is sent. Resolve true to send it later instead, behind others that
   * still wait: the composer then clears as if it had been sent.
   */
  onHoldSubmission?: (
    message: Readonly<{ submission: ComposerSubmission; requestedChoices: LeadRequestedChoices }>
  ) => Promise<boolean>
  /**
   * A typed message that could not be sent. Resolve true to keep it and send it later under the same
   * key: the composer then clears as if it had been sent.
   */
  onSubmissionUnsent?: (
    message: Readonly<{ submission: ComposerSubmission; requestedChoices: LeadRequestedChoices }>,
    error: unknown
  ) => Promise<boolean>
  /** Messages the host still holds, shown right above the composer. */
  unsent?: JSX.Element
  onDraftChange: (value: string) => void
  /** Opens the details panel; without it the header leaves the button out. */
  onOpenDetails?: () => void
  /** Opens conversation search; without it the header leaves the button out. */
  onOpenSearch?: () => void
  /**
   * The host's own bar already names this conversation (Octy on a phone and on the web): the header
   * keeps its people and actions and leaves out the title, the Agent's status and Mark read, since
   * an open conversation reads itself.
   */
  titledByHost?: boolean
  /** This host connects the workspace and exposes its machine selection. */
  showWorkspaceMachinePicker?: boolean
  machineApprovalReview?: MachineApprovalReview
  onOpenTask: (taskId: string) => void
  onMarkRead: (lastReadSequence: number) => Promise<void>
  onMarkThreadRead: (rootId: string, lastReadSequence: number) => Promise<void>
  onMarkThreadUnread: (rootId: string) => Promise<void>
  /**
   * Whether this conversation reads as unread (marked unread, or new messages). The header's
   * Mark read option is disabled, "Already read", when this is false. Left out, it stays enabled.
   */
  unread?: boolean
  onThreadDraftChange: (value: string) => void
  onThreadChange: (messageId: string | null) => void
  privateContent?: PrivateContentResolver
  searchTargetMessageId: string | null
  tasks: readonly TaskSummary[]
  threadDraft: string
  threadRootMessageId: string | null
  voice?: VoiceClient
  /**
   * The host's explicit grant that voice mode can run (ADEA Desktop only). Without it an Agent
   * conversation shows voice mode disabled, even when the voice client could converse.
   */
  desktopVoiceMode?: boolean
  workspaceId: string
  /** Guest links of this conversation, opened on this web origin. */
  guestShares?: Readonly<{ linkOrigin: string }>
  /** Saves the conversation as a file, where the host can. */
  onSaveCopy?: () => void
}) {
  const active = useViewActive()
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[props.workspaceId] ?? 0
  )
  const [requestedChoices, setRequestedChoices] = createSignal<LeadRequestedChoices>({})
  const [groupAddressWarning, setGroupAddressWarning] = createSignal(false)
  createNoticeToast(
    () =>
      groupAddressWarning() &&
      'The message was posted, but addressing was not confirmed. Check its status before retrying.',
    { key: 'conversation-group-address-warning', tone: 'warning' }
  )
  // Why a new conversation's opening message failed, for the conversation it was sent to. It was
  // sent before this composer existed, so the composer shows it until the person sends again.
  const [openingFailure, setOpeningFailure] =
    createSignal<Readonly<{ channelId: string; message: string }>>()
  /** The message being sent, and the newest one loaded before it (none before the first page). */
  const [optimisticMessage, setOptimisticMessage] = createSignal<Readonly<{
    after?: number
    message: OpenedMessage
  }> | null>(null)
  // Messages whose lead turn this computer's agent host refused before anything ran: they read
  // "Not sent", and the one of the turn the lead controls show offers Retry (row 10 of the
  // 2026-11-27 Mac cert: a second send refused in 2 ms still read as sent).
  const [notSent, setNotSent] = createSignal<ReadonlySet<string>>(new Set())
  const [notSentRetry, setNotSentRetry] = createSignal<Readonly<{
    messageId: string
    retry: () => void
  }> | null>(null)
  const sendRefused = (
    send: Readonly<{ messageId: string; refused: boolean; retry: () => void }>
  ) => {
    setNotSent((current) => {
      if (current.has(send.messageId) === send.refused) return current
      const next = new Set(current)
      if (send.refused) next.add(send.messageId)
      else next.delete(send.messageId)
      return next
    })
    // Retry prepares the turn the controls show, so only its message offers it.
    setNotSentRetry(send.refused ? { messageId: send.messageId, retry: send.retry } : null)
  }
  // By refused message: a resend whose answer was lost keeps its key, so it is not posted twice.
  const resends = createComposerSubmissionIdentity(createClientRequestId)
  /** Sends a refused lead turn's message again, as a new message with the current model pick. */
  const sendAgain = async (messageId: string) => {
    const original = messages().find((message) => message.id === messageId)
    if (!original?.bodyText) return
    const content = {
      artifactIds: original.artifactIds ?? [],
      bodyText: original.bodyText,
      mentions: original.mentions ?? [],
    }
    await submit({
      ...content,
      idempotencyKey: resends.key({
        channelId: messageId,
        ...content,
        submissionContext: submissionContext(),
      }),
    }).then(
      ({ clearDraft, sent }) => {
        if (clearDraft || sent) resends.reset(messageId)
      },
      (error: unknown) => {
        setOpeningFailure({ channelId: original.channelId, message: composerFailureMessage(error) })
      }
    )
  }
  const retryOf = (messageId: string) => {
    const value = notSentRetry()
    return value?.messageId === messageId ? value.retry : undefined
  }
  let modelRequests:
    | ReturnType<typeof import('./lead-model-request').createLeadModelRequestResolver>
    | undefined
  let modelRequestClient = props.client
  let modelRequestGeneration = 0
  /** Returns whether it adopted a new client, which also cleared the requested choices. */
  const adoptModelRequestClient = (client: AgentHqApiClient) => {
    if (client === modelRequestClient) return false
    modelRequests?.reset()
    modelRequests = undefined
    modelRequestClient = client
    modelRequestGeneration++
    setRequestedChoices({})
    setGroupAddressWarning(false)
    setOptimisticMessage(null)
    return true
  }
  // The id, not the channel object: the channel list refetches after every message,
  // and a refetched copy of the same conversation must not drop the model choice
  // or the group addressing warning.
  const shownChannelId = createMemo(() => props.channel?.id)
  // For the open conversation's view below. Keyed on the id for the same reason: the transcript's
  // scroll-follow reset re-ran (forcing a layout and re-pinning a reader who had scrolled up) for
  // every refetched copy of the open channel, which is every message.
  const openChannelId = () => shownChannelId()!
  /**
   * The picks a message still in this conversation's draft was sent with, so sending it again after
   * the view was left asks for the same model.
   */
  const unacknowledgedChoices = (): LeadRequestedChoices => {
    const channelId = shownChannelId()
    if (!channelId) return {}
    const attempt = leadAttempts.get(
      channelId,
      submissionIdentity.retained(channelId) ||
        (props.draft.trim() ? props.retainedSubmission?.idempotencyKey : undefined)
    )
    return attempt ? picksOf(JSON.parse(attempt.choices) as LeadRequestedChoices) : {}
  }
  createEffect(
    () => [props.client, props.workspaceId, shownChannelId(), audienceEpoch()] as const,
    ([client]) => {
      adoptModelRequestClient(client)
      setRequestedChoices(untrack(unacknowledgedChoices))
      setGroupAddressWarning(false)
      modelRequests?.reset()
    }
  )
  const [leadReceipt, setLeadReceipt] = createSignal<ApiLeadTurnStatus | null>(null)
  // Updated on every message posted to an agent that lives with a provider, so its status follows it.
  const [externalSent, setExternalSent] = createSignal<
    Readonly<{ channelId: string; messageId: string; count: number }> | undefined
  >()
  const [externalWaiting, setExternalWaiting] = createSignal<ExternalAgentWaiting>()
  // The lead turn the controls show, so a follow-up typed while it runs joins its run (#386).
  const [shownLeadTurn, setShownLeadTurn] = createSignal<ApiLeadTurnStatus | null>(null)
  // Addressed turns exist only in an active group conversation. The controller that reads them loads
  // lazily and hands back one object; until it arrives the group reads like any other conversation.
  const [addressing, setAddressing] = createSignal<GroupAddressing>()
  const [openingAsk, setOpeningAsk] =
    createSignal<Readonly<{ ask: (ready: GroupAddressing) => void; channelId?: string }>>()
  createEffect(
    () => ({ opening: openingAsk(), ready: addressing(), channelId: props.channel?.id }),
    ({ channelId, opening, ready }) => {
      if (!opening || !ready) return
      setOpeningAsk(undefined)
      if (opening.channelId === channelId) opening.ask(ready)
    }
  )
  const isActiveGroup = () =>
    props.channel?.kind === 'group' && props.channel.lifecycleState === 'active'
  // A group's @ list offers its own Agents; picking one addresses it, like the recipient picker.
  // An accessor rather than a conditional prop: the composer reads it while sending, outside any root.
  const mentionAgents = () =>
    isActiveGroup()
      ? (addressing()?.mentionAgents() ?? groupMentionAgents(props.channel, props.agents))
      : props.agents
  const personLabel = (userId: string) => addressing()?.personLabel(userId)
  const writerLabel = ({ sender }: OpenedMessage) =>
    sender.kind === 'user' ? personLabel(sender.userId) : undefined
  const groupMentionsIn = (text: string) =>
    addressing()?.mentionsIn(text) ?? mentionRefs(draftMentions(text, mentionAgents(), new Set()))
  // A direct conversation becomes a group by adding people or Agents to it, from its header. One
  // filed in a project stays in it as a group.
  // Not one kept on this computer: its people and Agents are set when it starts.
  const keptHere = () => props.client.hasLocalAgent?.(props.workspaceId) === true
  const canAddPeople = () => canAddPeopleToConversation(props.channel) && !keptHere()
  const [addingPeople, setAddingPeople] = createSignal(false)
  const [sharingWithGuest, setSharingWithGuest] = createSignal(false)
  const [guestSharesAvailable, setGuestSharesAvailable] = createSignal(false)
  createEffect(
    () => (props.guestShares && !keptHere() ? [props.workspaceId, props.channel?.id] : undefined),
    (target) => {
      setGuestSharesAvailable(false)
      const [workspaceId, channelId] = target ?? []
      if (!workspaceId || !channelId) return
      let asked = guestSharesOn.get(workspaceId)
      if (!asked) {
        asked = import('./guest-share-model')
          .then(({ listGuestShares }) => listGuestShares(props.client, workspaceId, channelId))
          .then((read) => read !== 'off')
          .catch(() => {
            // No answer (not signed in yet, or offline): the next conversation asks again.
            guestSharesOn.delete(workspaceId)
            return false
          })
        guestSharesOn.set(workspaceId, asked)
      }
      void asked.then((on) => {
        if (workspaceId === props.workspaceId) setGuestSharesAvailable(on)
      })
    }
  )
  createEffect(canAddPeople, (can) => {
    if (!can) setAddingPeople(false)
  })
  const [messages, setMessages] = createSignal<readonly OpenedMessage[]>([])
  // The cursor of the page before the oldest loaded message, while older history exists.
  const [olderBefore, setOlderBefore] = createSignal<number | undefined>()
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  // Bumped whenever the shown history is replaced, so an older page in flight
  // for the previous history is dropped.
  let historyGeneration = 0
  // Nothing goes on reading pages for a view that was left.
  onCleanup(() => {
    historyGeneration += 1
  })
  // Messages sent from here that do not follow the newest loaded one: the history before them was
  // not read, or more arrived meanwhile. Each leaves once a page lists it.
  const unlisted = new Set<string>()
  // Whether the loaded page belongs to this conversation. Solid Query keeps the
  // previous result while the next key is in flight, so a page that only holds
  // another channel's messages must not render as this conversation's history
  // (nor as an empty transcript). A genuinely empty page does belong here.
  const [pageBelongsToChannel, setPageBelongsToChannel] = createSignal(false)
  const [transcript, setTranscript] = createSignal<HTMLDivElement>()
  const prefetchThread = usePrefetchThreadMessages(
    props.client,
    () => props.workspaceId,
    () => props.channel?.id
  )
  let lastMarkedRead = ''
  // The newest page first; live messages refetch it and append. Older history
  // loads page by page before the oldest loaded sequence.
  const messageQuery = useMessageListQuery(
    props.client,
    () => props.workspaceId,
    () => props.channel?.id,
    { limit: TRANSCRIPT_PAGE_MESSAGES, tail: true }
  )
  const fetchMessagePage = useFetchMessagePage(
    props.client,
    () => props.workspaceId,
    () => props.channel?.id
  )
  const boundMessageSend = useBoundMessageSend(
    () => props.client,
    () => props.workspaceId,
    () => props.channel?.id ?? ''
  )

  // Channel bookkeeping and page application are deliberately one effect. Two
  // effects race: Solid applies a cached query's result to the store before the
  // sibling reset effect runs, so returning to an already-loaded channel could
  // apply the cached page and then have the reset clear it, leaving the
  // transcript on the loading surface with no further update to recover it.
  // One effect makes the order explicit: reset first when the channel changes,
  // then accept whatever the query currently holds.
  let loadedChannelId: string | undefined
  // Seeds for the bookkeeping: the effect compares against them, so they are read once.
  let loadedWorkspaceId = untrack(() => props.workspaceId)
  let loadedAudienceEpoch = untrack(audienceEpoch)
  let loadedViewer = untrack(() => props.currentUserId)
  // The settled page already merged into this history, so a refetched copy of the same channel
  // does not merge the unchanged page into itself again and rebuild every row projection.
  let appliedPage: unknown
  // Live scroll position of the loaded channel — captured into the cache
  // entry on switch instead of writing a map on every scroll event.
  let liveReadingPosition: ConversationReadingPosition = { top: 0, following: true }
  // Sizes of the loaded channel's rows, saved and restored with its position.
  const rowSizes = createRowSizeMemory()
  onCleanup(rowSizes.dispose)
  /** Keeps the loaded conversation's history and the reader's place in it for the next visit. */
  const rememberLoaded = (history: TranscriptHistory) => {
    if (!loadedChannelId) return
    // The outgoing view as it stands now, not a subscription to it.
    const shownRows = untrack(transcriptWindow.shown)
    const sizes = rowSizes.snapshot()
    // Counted without the gaps between rows, so rather too many than too few.
    let placeRows = 0
    for (let height = 0; placeRows < shownRows.length; placeRows += 1) {
      if (height > liveReadingPosition.top + TRANSCRIPT_PLACE_BELOW) break
      height += sizes.get(shownRows[placeRows]!.id) ?? TRANSCRIPT_ROW_RESERVE
    }
    rememberTranscript(
      loadedWorkspaceId,
      loadedAudienceEpoch,
      loadedViewer,
      loadedChannelId,
      withoutUnlisted(history, unlisted),
      shownRows[0]?.sequence,
      liveReadingPosition,
      sizes,
      untrack(() => transcriptMessages().length - transcriptWindow.hidden()),
      placeRows
    )
  }
  // New conversation and the Agents page replace this view: without this the reader came back to
  // the place saved at the last switch between conversations.
  onCleanup(() =>
    rememberLoaded(untrack(() => ({ messages: messages(), olderBefore: olderBefore() })))
  )
  createEffect(
    () => {
      const epoch = audienceEpoch()
      // The query can retain its previous success until Solid Query's queued update runs. Only a
      // page admitted under this audience may refill history.
      return {
        epoch,
        viewer: props.currentUserId,
        channel: props.channel,
        workspaceId: props.workspaceId,
        data: settledConversationPage(messageQuery, epoch),
      }
    },
    ({ epoch, viewer, channel, workspaceId, data }) => {
      for (const [key, cached] of transcriptCache)
        if (
          (viewer !== undefined && cached.viewer !== viewer) ||
          (cached.workspaceId === workspaceId && cached.audienceEpoch !== epoch)
        )
          transcriptCache.delete(key)
      if (viewer !== undefined && viewer !== windowViewer) {
        if (windowViewer !== undefined) forgetPrivateBodies()
        windowViewer = viewer
      }
      // Not known yet, or briefly not known, is not another account.
      const viewerChanged =
        viewer !== undefined && loadedViewer !== undefined && viewer !== loadedViewer
      if (viewer !== undefined && loadedViewer === undefined) loadedViewer = viewer
      // The history the page merges into. Kept here rather than read back after the reset below:
      // a signal read after a write still returns the value before it until the next flush. A
      // snapshot (`untrack`), not an input: this effect writes the history itself, so following it
      // would re-run the effect on its own writes.
      let history = untrack(() => ({ messages: messages(), olderBefore: olderBefore() }))
      if (
        channel?.id !== loadedChannelId ||
        viewerChanged ||
        epoch !== loadedAudienceEpoch ||
        workspaceId !== loadedWorkspaceId
      ) {
        setLeadReceipt(null)
        setShownLeadTurn(null)
        if (!viewerChanged) rememberLoaded(history)
        loadedViewer = viewer ?? loadedViewer
        loadedChannelId = channel?.id
        loadedWorkspaceId = workspaceId
        loadedAudienceEpoch = epoch
        // Restore the last-known transcript for the incoming channel. The merge
        // below reconciles it with the fresh page when the refetch lands, so the
        // stale copy is a render bridge, not a second source of truth.
        const cached = channel
          ? cachedTranscript(workspaceId, epoch, viewer, channel.id)
          : undefined
        // Before the rows are rebuilt, so each reads its remembered size.
        rowSizes.adopt(cached?.rowSizes)
        // A reader following the newest message needs only the rows in view; a
        // reader parked higher up gets back the rows they had, so the saved offset
        // lands in the layout it was read from.
        if (cached && !cached.readingPosition.following)
          transcriptWindow.restart(cached.shownRows, cached.placeRows)
        else transcriptWindow.restart()
        history = { messages: cached?.messages ?? [], olderBefore: cached?.olderBefore }
        setMessages(history.messages)
        setOlderBefore(history.olderBefore)
        setLoadingOlder(false)
        historyGeneration++
        unlisted.clear()
        liveReadingPosition = cached?.readingPosition ?? { top: 0, following: true }
        setOptimisticMessage(null)
        setPageBelongsToChannel(false)
        appliedPage = undefined
      }
      if (!channel || !data) {
        appliedPage = undefined
        return
      }
      if (data === appliedPage) return
      appliedPage = data
      const all = data.messages
      const page = all.every((message) => message.channelId === channel.id)
        ? all
        : all.filter((message) => message.channelId === channel.id)
      const belongs = page.length > 0 || all.length === 0
      setPageBelongsToChannel(belongs)
      if (!belongs) return
      // Only a sent message was shown: the window opens at the newest rows, not at that message.
      if (unlisted.size && !withoutUnlisted(history, unlisted).messages.length)
        transcriptWindow.restart()
      const next = withTailPage(
        history,
        { messages: page, nextBeforeSequence: data.nextBeforeSequence },
        unlisted
      )
      for (const { id } of page) unlisted.delete(id)
      setMessages(next.messages)
      setOlderBefore(next.olderBefore)
      if (bodiesOpened(history.messages, page))
        untrack(() => void openOlder(next.messages, channel.id, epoch))
    }
  )

  // The key that opens sealed bodies can arrive after older pages were read. Only the newest page is
  // read again then, so the older messages still sealed are read here.
  const openOlder = async (
    loaded: readonly OpenedMessage[],
    channelId: string,
    epoch: number
  ): Promise<void> => {
    const generation = historyGeneration
    let sealed = loaded.filter(isUnopened)
    try {
      while (sealed.length) {
        const page = await fetchMessagePage({
          beforeSequence: sealed.at(-1)!.sequence + 1,
          limit: TRANSCRIPT_PAGE_MESSAGES,
        })
        if (generation !== historyGeneration || page.conversationAudienceEpoch !== epoch) return
        const opened = new Map(
          page.messages
            .filter((message) => message.channelId === channelId && !isUnopened(message))
            .map((message) => [message.id, message])
        )
        setMessages((current) =>
          current.map((message) => (isUnopened(message) && opened.get(message.id)) || message)
        )
        const oldest = page.messages[0]?.sequence ?? 0
        sealed = sealed.slice(0, -1).filter(({ sequence }) => sequence < oldest)
      }
    } catch {
      // They keep saying they could not be opened; opening the conversation again reads them.
    }
  }

  // The page before the oldest loaded message. A page that lands after the
  // conversation or its audience changed belongs to history no longer shown.
  const loadOlder = async (maxPages = SEARCH_HIT_PAGES) => {
    const before = olderBefore()
    const channelId = props.channel?.id
    const epoch = audienceEpoch()
    if (before === undefined || !channelId || loadingOlder()) return
    const generation = historyGeneration
    const current = () => generation === historyGeneration
    setLoadingOlder(true)
    try {
      // A busy thread's replies can fill whole pages, and none of them is a row here: the read goes
      // on to a page that has one, or the control would seem to do nothing.
      let cursor: number | undefined = before
      const rows = transcriptMessages().length
      for (let pages = 0; cursor !== undefined && pages < maxPages; pages += 1) {
        const asked: number = cursor
        const page = await fetchMessagePage({
          beforeSequence: asked,
          limit: TRANSCRIPT_PAGE_MESSAGES,
        })
        // A tail that restarted the window meanwhile moved the cursor on.
        if (!current() || olderBefore() !== asked || page.conversationAudienceEpoch !== epoch)
          return
        const next = withOlderPage(
          { messages: messages(), olderBefore: asked },
          {
            messages: page.messages.filter((message) => message.channelId === channelId),
            nextBeforeSequence: page.nextBeforeSequence,
          }
        )
        setMessages(next.messages)
        setOlderBefore(next.olderBefore)
        // The window reads the list it pins against, so the page must be applied
        // before it reveals: a reveal against the old list sees nothing hidden.
        flush()
        if (transcriptMessages().length > rows) break
        cursor = next.olderBefore
      }
      // The page lands above the window, unmounted; one chunk of it is shown.
      transcriptWindow.reveal()
    } catch {
      // The control stays for another try; the scroller leaves a failure to its host.
      if (current())
        notifyError('Earlier messages could not be loaded. Try again.', {
          key: 'conversation-older-messages',
        })
    } finally {
      if (current()) setLoadingOlder(false)
    }
  }

  // One object per pick, so picking the same result again goes back to it.
  const searchTarget = createMemo(() => {
    const id = props.searchTargetMessageId
    return id ? { id } : undefined
  })
  type SearchTarget = ReturnType<typeof searchTarget>
  // The hit the reader was already taken to: later messages leave them where they are.
  let landedTarget: SearchTarget
  let searchedPages: {
    target?: SearchTarget
    thread?: string | null
    before?: number
    count: number
  } = { count: 0 }
  createEffect(
    () => {
      const target = searchTarget()
      if (!target) return
      const loaded = messages()
      // Rows restored from memory can still move when the fresh page lands.
      const fresh = !messageQuery.isFetching && loaded[0]?.channelId === props.channel?.id
      // A hit, or the thread it is in, can be older than the loaded history. The thread finds its
      // own reply: a device workspace lists a conversation without them.
      const thread = props.threadRootMessageId
      const wanted = thread ?? target.id
      const missing = !loaded.some((message) => message.id === wanted)
      return {
        target,
        thread,
        fresh,
        older: fresh && missing && !loadingOlder() ? olderBefore() : undefined,
      }
    },
    (search) => {
      if (!search) return
      const { target, thread, fresh, older } = search
      if (target === landedTarget) return
      if (target !== searchedPages.target) searchedPages = { target, thread, count: 0 }
      // The thread the hit was opened in was left: it is not looked for among the conversation's rows.
      if (searchedPages.thread && thread !== searchedPages.thread) {
        landedTarget = target
        return
      }
      // A cursor that did not move is a page that failed: it is not asked for again.
      if (
        older !== undefined &&
        older !== searchedPages.before &&
        searchedPages.count < SEARCH_HIT_PAGES
      ) {
        searchedPages = { ...searchedPages, before: older, count: searchedPages.count + 1 }
        // One page at a time: this effect counts them.
        untrack(() => void loadOlder(1))
      }
      transcriptWindow.revealTo(target.id)
      requestAnimationFrame(() => {
        const row = transcript()?.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(target.id)}"]`
        )
        if (!row) return
        // Leaving the newest rows for the hit: they are not trimmed back to on the way.
        followPending = false
        scrollToSearchHit(row)
        if (fresh) landedTarget = target
      })
    }
  )

  // Every root-level transcript fact and the backfill ids come from one pass over the loaded
  // messages: a long conversation would otherwise be filtered, reduced, scanned and flattened
  // again for each update.
  const transcriptProjection = createMemo(() => {
    const root: OpenedMessage[] = []
    let rootTranscript: OpenedMessage[] | undefined
    const rootArtifactIds: string[] = []
    const allArtifactIds: string[] = []
    let latestSequence = 0
    let newestUser: OpenedMessage | undefined
    let lastAgent: OpenedMessage | undefined
    for (const message of messages()) {
      const artifactIds = message.artifactIds
      for (const artifactId of artifactIds) allArtifactIds.push(artifactId)
      if (message.threadRootMessageId) continue
      root.push(message)
      for (const artifactId of artifactIds) rootArtifactIds.push(artifactId)
      const sequence = message.sequence
      if (sequence > latestSequence) latestSequence = sequence
      const kind = message.sender.kind
      if (kind === 'user') newestUser = message
      else if (kind === 'agent') lastAgent = message
      if (kind !== 'system' || shownInTranscript(message)) {
        if (rootTranscript) rootTranscript.push(message)
      } else if (!rootTranscript) rootTranscript = root.slice(0, -1)
    }
    for (const artifactId of allArtifactIds) rootArtifactIds.push(artifactId)
    return {
      root,
      transcript: rootTranscript ?? root,
      artifactIds: rootArtifactIds,
      latestSequence,
      newestUserId: newestUser?.id,
      answeredMessageId: lastAgent?.replyToMessageId,
    }
  })
  const rootMessages = () => transcriptProjection().root
  const newestUserMessageId = createMemo(() => transcriptProjection().newestUserId)
  const answeredMessageId = createMemo(() => transcriptProjection().answeredMessageId)
  const latestRootSequence = createMemo(() => transcriptProjection().latestSequence)
  // The message being sent, until its stored copy is in the transcript: the event stream or a page
  // read can bring that copy before the send itself is answered.
  const shownOptimisticMessage = createMemo(() => {
    const sending = optimisticMessage()
    if (!sending) return null
    const { after, message } = sending
    const stored = rootMessages().some(
      (candidate) =>
        candidate.sender.kind === 'user' &&
        candidate.bodyText === message.bodyText &&
        // With no history loaded at the send, only its time tells this message from an older one.
        (after === undefined
          ? Date.parse(candidate.createdAt) >= Date.parse(message.createdAt) - SEND_CLOCK_SKEW_MS
          : candidate.sequence > after)
    )
    return stored ? null : message
  })

  // One stable marker: the effect re-evaluates it when the transcript changes,
  // and the focus/visibility listeners call the same closure for the life of
  // the component instead of being detached and re-registered per message.
  // The effect below hands over the view it tracks; the focus and visibility listeners read it
  // as it is when they fire.
  const visibleView = () => {
    const projection = transcriptProjection()
    return {
      active: active(),
      channel: props.channel,
      pending: messageQuery.isPending,
      roots: projection.root,
      latestSequence: projection.latestSequence,
    }
  }
  const markVisible = (view: ReturnType<typeof visibleView> = visibleView()) => {
    // Messages that arrive while the view is hidden stay unread until it shows.
    if (!view.active) return
    const { channel, roots } = view
    if (!channel || view.pending) return
    // On a switch the rows are still the outgoing conversation's until its history is replaced.
    if (!roots.length || roots[0]!.channelId !== channel.id) return
    const lastReadSequence = view.latestSequence
    const key = `${channel.id}:${lastReadSequence}`
    if (document.visibilityState !== 'visible' || !document.hasFocus() || lastMarkedRead === key)
      return
    lastMarkedRead = key
    void props.onMarkRead(lastReadSequence).catch(() => {
      if (lastMarkedRead === key) lastMarkedRead = ''
    })
  }
  createEffect(visibleView, (view) => {
    markVisible(view)
  })
  const markVisibleOnEvent = () => markVisible()
  onSettled(() => {
    window.addEventListener('focus', markVisibleOnEvent)
    document.addEventListener('visibilitychange', markVisibleOnEvent)
    return () => {
      window.removeEventListener('focus', markVisibleOnEvent)
      document.removeEventListener('visibilitychange', markVisibleOnEvent)
    }
  })

  const root = createMemo(() =>
    props.threadRootMessageId
      ? rootMessages().find(({ id }) => id === props.threadRootMessageId)
      : undefined
  )
  const artifactPager = useArtifactOlderPages(props.client, () => props.workspaceId)
  const artifactById = createMemo(
    () => new Map(props.artifacts.map((artifact) => [artifact.id, artifact]))
  )
  // The artifact list is a page now, and this map is how a message's attachments resolve: the ids
  // these rows name are read by id and merged into that list, so an attachment older than the page
  // resolves here instead of rendering "Unavailable Artifact".
  useArtifactBackfill(
    props.client,
    () => props.workspaceId,
    () => transcriptProjection().artifactIds
  )
  const taskById = createMemo(() => new Map(props.tasks.map((task) => [task.id, task])))
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  // Other members write in a shared workspace's conversations. One kept on this machine has only
  // its owner, whose id there can predate the account.
  const rowReader = () =>
    props.client.hasLocalAgent?.(props.workspaceId) ? undefined : props.currentUserId
  const directAgent = createMemo(() =>
    props.channel?.agentId
      ? props.agents.find(({ id }) => id === props.channel?.agentId)
      : undefined
  )
  // The answer awaited from an agent that lives with a provider. The event stream can bring it
  // before its delivery reads answered, and then it is no longer awaited.
  const awaitedExternal = createMemo(() => {
    const agent = directAgent()
    if (!agent?.external || agent.external.state === 'revoked') return undefined
    const optimistic = shownOptimisticMessage()
    if (optimistic && isExternalAgentConversation(props.channel, agent)) {
      return { agent, phase: 'sending' as const, since: optimistic.createdAt }
    }
    const waiting = externalWaiting()
    if (!waiting || waiting.channelId !== openChannelId()) return undefined
    const { messageId, phase, workingText } = waiting
    const answered = rootMessages().some(
      ({ replyToMessageId, sender }) =>
        messageId !== undefined && sender.kind === 'agent' && replyToMessageId === messageId
    )
    if (answered) return undefined
    const asked = messageId ?? newestUserMessageId()
    return {
      agent,
      phase,
      since: rootMessages().find(({ id }) => id === asked)?.createdAt,
      workingText,
    }
  })
  const openingMessages = () =>
    (messageQuery.isPending || !pageBelongsToChannel()) &&
    !messageQuery.isError &&
    !messages().length
  /**
   * Voice mode in an Agent conversation: the first Agent reply to the spoken message, never one to
   * an earlier message still being answered, read aloud by the composer. Undefined when none
   * arrives in time or the turn is abandoned.
   *
   * Bound to one conversation: the client, viewer, workspace, channel and audience it was made
   * for. Once any of them changes the wait ends with nothing, and it only ever reads messages of
   * its own channel, so a turn spoken in one conversation never hears another's reply.
   */
  const voiceScope = () =>
    [
      props.client,
      props.currentUserId,
      props.workspaceId,
      props.channel?.id,
      audienceEpoch(),
    ] as const
  const sameVoiceScope = (
    left: ReturnType<typeof voiceScope>,
    right: ReturnType<typeof voiceScope>
  ) => left.every((value, index) => value === right[index])
  // Pending reply waits, checked by one effect owned by this surface whenever the transcript, the
  // lead turn or the scope changes. A wait that settles removes itself, which a Set allows mid-iteration.
  const voiceReplyWaits = new Set<() => void>()
  createEffect(
    () => [rootMessages(), voiceScope(), shownLeadTurn(), notSent()] as const,
    () => {
      for (const check of voiceReplyWaits) check()
    }
  )
  // Leaving the surface ends every wait with nothing.
  let surfaceDisposed = false
  onCleanup(() => {
    surfaceDisposed = true
    for (const check of voiceReplyWaits) check()
  })
  const awaitAgentReplyIn =
    (scope: ReturnType<typeof voiceScope>) =>
    (signal: AbortSignal): Promise<string | undefined> => {
      const channelId = scope[3]
      const inScope = () => !surfaceDisposed && sameVoiceScope(scope, untrack(voiceScope))
      if (signal.aborted || !channelId || !inScope()) return Promise.resolve(undefined)
      const after = untrack(latestRootSequence)
      const turnBefore = untrack(shownLeadTurn)
      const answering = turnBefore !== null && !turnBefore.publishedMessageId
      return new Promise<string | undefined>((resolve) => {
        let settled = false
        const settle = (text: string | undefined) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal.removeEventListener('abort', abandon)
          voiceReplyWaits.delete(check)
          resolve(text)
        }
        const abandon = () => settle(undefined)
        const check = () => {
          if (!inScope()) return settle(undefined)
          const here = untrack(rootMessages).filter(
            (message) => message.channelId === channelId && message.sequence > after
          )
          const spoken = here.find(({ sender }) => sender.kind === 'user')
          if (!spoken) return
          // Behind an unfinished turn, a turn of its own says which message is its answer. A
          // follow-up that joined the running turn has none, and that turn's answer is its own.
          const ownTurn =
            answering && untrack(leadReceipt)?.messageId === spoken.id
              ? untrack(shownLeadTurn)
              : undefined
          const text = here.find(
            (message) =>
              message.sequence > spoken.sequence &&
              message.sender.kind === 'agent' &&
              (message.replyToMessageId ?? spoken.id) === spoken.id &&
              (ownTurn === undefined ||
                (ownTurn?.messageId === spoken.id && ownTurn.publishedMessageId === message.id)) &&
              !message.deleted &&
              message.bodyText?.trim()
          )?.bodyText
          if (text) return settle(text)
          // The turn this message asked for ended without an answer, so none is coming.
          const turn = untrack(shownLeadTurn)
          const unanswered =
            turn &&
            (['failed', 'cancelled', 'timed_out'].includes(turn.state) ||
              untrack(notSent).has(turn.messageId))
          if (
            unanswered &&
            untrack(rootMessages).some(
              ({ id, sequence }) => id === turn.messageId && sequence > after
            )
          )
            settle(undefined)
        }
        const timer = setTimeout(abandon, VOICE_REPLY_TIMEOUT_MS)
        signal.addEventListener('abort', abandon, { once: true })
        voiceReplyWaits.add(check)
      })
    }
  const voiceEligible = createMemo(() =>
    Boolean(
      props.voice && (directAgent() || isWorkspaceLeadConversation(props.channel, directAgent()))
    )
  )
  // A new reply source for every conversation scope, so the composer starts voice mode afresh. A
  // refetched copy of the same channel is the same scope and keeps the turn.
  const shownVoiceScope = createMemo(voiceScope, { equals: sameVoiceScope })
  const voiceReply = createMemo(() =>
    voiceEligible() ? awaitAgentReplyIn(shownVoiceScope()) : undefined
  )
  // What a send is keyed by: the group's recipients, or who pays for the lead. A model the composer
  // picks by itself does not make it another message: the first try may have arrived. An accessor
  // rather than a conditional prop: the composer reads it while sending, outside any root.
  const submissionContext = () =>
    isActiveGroup()
      ? recipientsSubmissionContext(
          addressing()?.recipients() ?? [],
          requestedChoices().payer ?? octyDefaultPayer(props.workspaceId)
        )
      : isWorkspaceLeadConversation(props.channel, directAgent())
        ? leadRequestedChoicesKey({
            // As it is sent: a payer changed in Settings makes a retry another request.
            payer: requestedChoices().payer ?? octyDefaultPayer(props.workspaceId),
          })
        : undefined
  const conversationPeople = createMemo(() =>
    props.channel ? peopleForConversation(props.channel, props.agents, directAgent()) : []
  )
  // The channel list refreshes after every message; the header keeps its avatars
  // unless a person in it actually changed.
  const conversationPeopleRows = keyedRows(
    conversationPeople,
    (person) => person.id,
    (previous, next) =>
      previous.active === next.active &&
      previous.label === next.label &&
      previous.kind === next.kind &&
      previous.avatarRef === next.avatarRef
  )
  // A hit among the conversation's own rows is not in the thread, which would read back for it.
  const threadSearchTarget = createMemo(() => {
    const target = props.searchTargetMessageId
    return target !== props.threadRootMessageId && rootMessages().some(({ id }) => id === target)
      ? null
      : target
  })
  // The thread column: the focused thread when its root is inside the loaded
  // page, the placeholder panel when a deep link names a root this window
  // cannot show, and nothing — no second column — when no thread is open.
  // A refreshed root object updates metadata without disposing its pending
  // composer. Changing the root identity still disposes the previous thread.
  // The Tasks sidebar's slot for the open thread, while this conversation is the one shown.
  const threadHost = () => (active() ? messageThreadHost() : undefined)
  /** Focuses the message field, when what held the keyboard's focus is gone. */
  const resumeInComposer = () => {
    if (focusDropped()) document.getElementById(`composer-${openChannelId()}`)?.focus()
  }
  // A button of the turn's card goes once it is used: Start, an approval's choices, Submit answer.
  createEffect(
    () => [transcript(), shownChannelId()] as const,
    ([element]) => element && keepFocusWithin(element, resumeInComposer)
  )
  // In a narrow window the thread covers the conversation, and with it the button that opened it: the
  // focus goes on in the thread. Closed with the focus inside, the thread gives it back to that button.
  createEffect(
    () => props.threadRootMessageId,
    (rootId) => {
      if (!rootId) return
      const channelId = shownChannelId()
      requestAnimationFrame(() => {
        const focused = document.activeElement
        if (
          focused &&
          transcript()?.contains(focused) &&
          getComputedStyle(focused).visibility === 'hidden'
        )
          document
            .querySelector<HTMLElement>(
              '[data-conventional-thread] button[aria-label="Close thread"]'
            )
            ?.focus()
      })
      // Followed as it moves: the thread's nodes can be gone by the time it is cleaned up.
      let inside = false
      const follow = ({ target }: FocusEvent) => {
        inside = target instanceof Element && target.closest('[data-conventional-thread]') !== null
      }
      document.addEventListener('focusin', follow)
      return () => {
        document.removeEventListener('focusin', follow)
        if (!inside) return
        requestAnimationFrame(() => {
          if (surfaceDisposed || !active() || props.threadRootMessageId || !focusDropped()) return
          // Another conversation was opened: the keys that step through them stay with the page.
          if (channelId !== shownChannelId()) return
          transcript()
            ?.querySelector<HTMLElement>(
              `[data-message-id="${CSS.escape(rootId)}"] button[aria-label="Thread"]`
            )
            ?.focus()
          resumeInComposer()
        })
      }
    }
  )
  // A builder, not one element: the column and the sidebar slot each draw their own copy, so
  // moving between them never has one place remove the other's nodes.
  const threadPanel = () => (
    <Show when={props.threadRootMessageId} keyed>
      {(rootId) => (
        <Loading fallback={null}>
          <ConversationThread
            rootId={rootId}
            root={root()}
            agents={props.agents}
            artifacts={props.artifacts}
            channelId={props.channel?.id ?? ''}
            conversationName={directAgent()?.name ?? props.channel?.title}
            client={props.client}
            currentUserId={rowReader()}
            draft={props.threadDraft}
            onClose={() => props.onThreadChange(null)}
            onDraftChange={props.onThreadDraftChange}
            onSentAway={(bodyText) => clearSentDraft(`thread:${rootId}`, bodyText)}
            onMarkRead={(sequence) => props.onMarkThreadRead(rootId, sequence)}
            onMarkUnread={() => props.onMarkThreadUnread(rootId)}
            onOpenTask={props.onOpenTask}
            personLabel={personLabel}
            privateContent={props.privateContent}
            searchTargetMessageId={threadSearchTarget()}
            tasks={props.tasks}
            voice={props.voice}
            workspaceId={props.workspaceId}
          />
        </Loading>
      )}
    </Show>
  )
  // The thread as a column beside the transcript, while Tasks has no slot for it. A memo, so
  // the pane reading its prop again does not build a second copy.
  const threadColumn = createMemo(() =>
    props.threadRootMessageId && !threadHost() ? threadPanel() : undefined
  )

  // A thread opened from the keyboard is far from the message that opened it: its reply box gets the
  // focus. A closed one takes its focused control away, and the message gets the focus back.
  createEffect(
    () => {
      const focused = document.activeElement
      return {
        rootId: props.threadRootMessageId,
        channelId: openChannelId(),
        held: Boolean(focused?.closest('[data-conventional-thread]')),
        openedFrom: focused?.matches('[aria-label="Thread"]:focus-visible')
          ? focused.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
          : undefined,
      }
    },
    (next, previous) => {
      if (next.rootId && next.rootId === next.openedFrom)
        requestAnimationFrame(() =>
          document.getElementById(`composer-thread-${next.rootId}`)?.focus()
        )
      if (next.rootId || !previous?.rootId || !next.held || next.channelId !== previous.channelId)
        return
      const opener = untrack(transcript)?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(previous.rootId)}"] button[aria-label="Thread"]`
      )
      const landing = opener ?? document.getElementById(`composer-${next.channelId}`)
      landing?.focus()
    }
  )

  /** Says a message was not sent, once the person has left its conversation. */
  const notSentToast = () => {
    const channelId = props.channel?.id
    const conversationName = directAgent()?.name ?? props.channel?.title
    const home = workspaceStore.getState().selectedWorkspaceId
    return (error?: unknown) => {
      // Its draft stays in the workspace it was written in.
      const switched = workspaceStore.getState().selectedWorkspaceId !== home
      notifyError(composerFailureMessage(switched ? new WorkspaceSwitchedError() : error), {
        key: `composer-not-sent:${channelId}`,
        ...(conversationName ? { description: conversationName } : {}),
      })
    }
  }

  /**
   * `pickedChoices` stands in for the requested choices when the caller has just set them: a signal read
   * right after its write still returns the earlier value until the next flush.
   */
  const submit = async (
    submission: ComposerSubmission,
    pickedChoices?: LeadRequestedChoices
  ): Promise<ComposerSubmissionOutcome> => {
    setOpeningFailure(undefined)
    const choicesCleared = adoptModelRequestClient(props.client)
    const submittedClient = props.client
    const submittedClientGeneration = modelRequestGeneration
    const submittedWorkspaceId = props.workspaceId
    const submittedChannelId = props.channel?.id
    const submittedAudienceEpoch = audienceEpoch()
    const postMessage = boundMessageSend()
    // Who a group message addresses is chosen explicitly and resolved by identity, never by typed
    // name: the picker's Agents, then the group's Agents picked from the @ list.
    // Read now: another conversation may be shown by the time the message is ready to go.
    const toGroup = isActiveGroup()
    const submittedAgent = directAgent()
    const useLead = isWorkspaceLeadConversation(props.channel, submittedAgent)
    const composed: LeadRequestedChoices = choicesCleared
      ? {}
      : (pickedChoices ?? requestedChoices())
    if (useLead)
      leadAttempts.set(submittedChannelId ?? '', submission.idempotencyKey, {
        ...leadAttempts.get(submittedChannelId ?? '', submission.idempotencyKey),
        choices: leadRequestedChoicesKey(composed),
      })
    const groupAddressing = toGroup ? addressing() : undefined
    const addressedAgentIds = toGroup
      ? groupAddressedAgentIds(
          props.channel,
          groupAddressing?.recipients() ?? [],
          submission.mentions
        )
      : []
    // What the message is sent under. Opening another conversation meanwhile changes none of it: the
    // message still goes, to the conversation it was written in.
    const maySend = () =>
      props.client === submittedClient &&
      modelRequestClient === submittedClient &&
      modelRequestGeneration === submittedClientGeneration &&
      props.workspaceId === submittedWorkspaceId &&
      audienceEpoch() === submittedAudienceEpoch
    const stillCurrent = () =>
      !surfaceDisposed && maySend() && props.channel?.id === submittedChannelId
    // Names the conversation a send did not leave from, for a person who has moved on from it.
    const toastNotSent = notSentToast()
    const createdAt = new Date().toISOString()
    setOptimisticMessage({
      ...(pageBelongsToChannel() ? { after: latestRootSequence() } : {}),
      message: {
        artifactIds: submission.artifactIds,
        bodyText: submission.bodyText,
        channelId: props.channel?.id ?? '',
        createdAt,
        deleted: false,
        id: 'optimistic-message',
        mentions: submission.mentions,
        sender: { kind: 'user', userId: 'current-user' },
        sequence: Number.MAX_SAFE_INTEGER,
        updatedAt: createdAt,
        version: 0,
        workspaceId: props.workspaceId,
      },
    })
    try {
      // A follow-up typed while the chat's lead turn runs joins that run, as in Pi: the run takes it
      // at its next step and answers both. The message is then only a transcript entry, never a
      // second turn. When the run does not take it, it goes as its own turn, which waits.
      const attempt = leadAttempts.get(submittedChannelId ?? '', submission.idempotencyKey)
      const unsure = attempt?.unsure && { ...attempt.unsure, state: 'running' as const }
      const running = unsure ?? (useLead && !toGroup ? shownLeadTurn() : null)
      // A send the run took before its post failed stays taken once that run has ended.
      const sentAs = attempt?.as
      let steered = sentAs === 'joined'
      const sendingAs = (as: 'joined' | 'turn') =>
        leadAttempts.set(submittedChannelId ?? '', submission.idempotencyKey, {
          choices: leadRequestedChoicesKey(composed),
          as,
        })
      // One posted as its own turn may have arrived, and the run may be that very turn: joining it
      // would have the message answered twice.
      if (sentAs !== 'turn' && !steered && running?.state === 'running' && running.dispatchId) {
        const module = await import('./lead-chat')
        const asked = {
          choices: leadRequestedChoicesKey(composed),
          unsure: { dispatchId: running.dispatchId, messageId: running.messageId },
        }
        // Before it goes: the page can go away while the answer is on its way.
        leadAttempts.set(submittedChannelId ?? '', submission.idempotencyKey, asked)
        steered = await module.steerLeadFollowUp(
          submittedClient,
          submittedWorkspaceId,
          running,
          submission,
          unsure !== undefined
        )
        leadAttempts.set(submittedChannelId ?? '', submission.idempotencyKey, {
          choices: asked.choices,
        })
        if (steered) sendingAs('joined')
      } else if (sentAs !== 'turn' && !steered && running?.state === 'awaiting_input') {
        // The run waits on an answer, so this message is that answer, posted like a follow-up.
        const module = await import('./lead-chat')
        steered = await module.answerLeadFollowUp(
          submittedClient,
          submittedWorkspaceId,
          running,
          submission
        )
        if (steered) sendingAs('joined')
      }
      const newTurn = useLead && !steered
      // An Agent with a named model profile (#437) asks for its model unless one was picked here.
      const picked: LeadRequestedChoices =
        newTurn && !toGroup && submittedAgent?.modelProfileId && !composed.lead
          ? await (
              await import('./agent-model-profile-choice')
            ).withAgentModelProfile(submittedClient, submittedWorkspaceId, submittedAgent, composed)
          : composed
      // Who pays is set once in Settings › Machines › Octy and goes with every lead turn.
      const defaultPayer = picked.payer ?? octyDefaultPayer(submittedWorkspaceId)
      const choices: LeadRequestedChoices = defaultPayer
        ? { ...picked, payer: defaultPayer }
        : picked
      // Every new lead turn names its model: a pick, or the workspace's configured lead model for
      // "Default" (lead-model-request.ts).
      if (newTurn && !modelRequests) {
        const module = await import('./lead-chat')
        if (!maySend()) {
          toastNotSent()
          return { clearDraft: false }
        }
        modelRequests = module.createLeadModelRequestResolver(submittedClient)
        modelRequestClient = submittedClient
      }
      const requestedModelSelections = newTurn
        ? await modelRequests?.resolve(
            submittedWorkspaceId,
            submission.idempotencyKey,
            choices,
            maySend
          )
        : undefined
      // A follow-up the run took is posted whatever the view shows now: the agent has read it.
      if (!steered && !maySend()) {
        toastNotSent()
        return { clearDraft: false }
      }
      // The payer picked before the turn goes with the admission; Adea enforces it at prepare. In a
      // group it rides on the address request, which admits the group lead's turn.
      const requestedPayer = newTurn && choices.payer ? { fundingSource: choices.payer } : undefined
      const groupPayer = toGroup && choices.payer ? { fundingSource: choices.payer } : undefined
      if (newTurn) sendingAs('turn')
      const created = await postMessage({
        ...submission,
        ...(toGroup ? groupMessageFields(addressedAgentIds, groupPayer) : {}),
        ...(newTurn ? { leadTurn: true as const } : {}),
        ...(requestedModelSelections ? { requestedModelSelections } : {}),
        ...(requestedPayer ? { requestedPayer } : {}),
      })
      leadAttempts.settle(submittedChannelId ?? '', submission.idempotencyKey)
      // The message is posted whether or not this view is still current, so its recipients are
      // addressed either way. Each request is keyed on (message, Agent, revision), so a repeat is safe.
      const receipt = created.groupAddressRequest
      const validReceipt =
        receipt?.schemaVersion === 'group-address/v1' &&
        Array.isArray(receipt.outcomes) &&
        receipt.outcomes.length === addressedAgentIds.length &&
        receipt.outcomes.every(
          (entry, index) =>
            entry.agentId === addressedAgentIds[index] &&
            (entry.status === 'unavailable' ||
              (['pending', 'not_lead', 'admitted'].includes(entry.status) &&
                typeof entry.turnId === 'string'))
        )
      if (addressedAgentIds.length && !validReceipt && stillCurrent()) setGroupAddressWarning(true)
      if (validReceipt && receipt) {
        const agentIds = receipt.outcomes
          .filter((entry) => entry.status === 'pending')
          .map((entry) => entry.agentId)
        if (groupAddressing) void groupAddressing.address(created.message.id, agentIds, groupPayer)
        // A new group's opening message is sent before the group's addressing has loaded.
        else if (stillCurrent())
          setOpeningAsk({
            channelId: submittedChannelId,
            ask: (ready) => void ready.address(created.message.id, agentIds, groupPayer),
          })
      }
      const sentAway = () => {
        // The controls that prepare a just-sent turn are not on screen for this one, and nothing
        // else would: Octy would never answer. As there, this never starts the turn.
        if (created.leadTurn && maySend())
          void submittedClient
            .prepareLeadTurn(submittedWorkspaceId, created.leadTurn.intentId)
            .catch(() => undefined)
        return { clearDraft: false, sent: Boolean(created.message?.id) }
      }
      if (!stillCurrent()) return sentAway()
      if (submittedAgent?.external && submittedChannelId) {
        setExternalSent((previous) => ({
          channelId: submittedChannelId,
          messageId: created.message.id,
          count: (previous?.count ?? 0) + 1,
        }))
      }
      if (created.leadTurn) {
        unpreparedTurns.sent(created.leadTurn.intentId)
        setLeadReceipt({
          schemaVersion: 'adea-lead-turn/v1',
          intentId: created.leadTurn.intentId,
          messageId: created.leadTurn.messageId,
          state: 'blocked',
          availability: 'unavailable',
          reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
        })
      }
      // Merge the committed message immediately: the list invalidation that
      // follows refetches the page, but the transcript should not wait a round
      // trip (or drop the optimistic row first) to show what the server
      // already confirmed.
      const shownMessages = messages()
      const newest = shownMessages.at(-1)
      const follows =
        created.message.sequence === (newest?.sequence ?? 0) + 1 &&
        !(newest && unlisted.has(newest.id))
      if (!follows && !shownMessages.some(({ id }) => id === created.message.id))
        unlisted.add(created.message.id)
      setMessages((current) => {
        if (current.some(({ id }) => id === created.message.id)) return current
        return [...current, created.message].toSorted(
          (left, right) => left.sequence - right.sequence
        )
      })
      return messageSubmissionOutcome(created, stillCurrent())
    } catch (error) {
      if (messageAlreadyArrived(error)) {
        if (toGroup) return { clearDraft: stillCurrent(), sent: true }
        leadAttempts.settle(submittedChannelId ?? '', submission.idempotencyKey)
        // Its turn is prepared as a just-sent one is: the lost answer was what would have named it.
        const turn = useLead
          ? await submittedClient
              .getChannelLeadTurn(submittedWorkspaceId, submittedChannelId!)
              .then(({ leadTurn }) => leadTurn)
              .catch(() => undefined)
          : undefined
        if (stillCurrent()) {
          if (turn) setLeadReceipt(turn)
          void messageQuery.refetch()
        } else if (turn?.state === 'blocked' && maySend())
          void submittedClient
            .prepareLeadTurn(submittedWorkspaceId, turn.intentId)
            .catch(() => undefined)
        return { clearDraft: stillCurrent(), sent: true }
      }
      // The composer says why while it still shows this conversation; elsewhere nothing would.
      if (
        !props.onSubmissionUnsent &&
        (surfaceDisposed || props.channel?.id !== submittedChannelId)
      )
        toastNotSent(error)
      throw error
    } finally {
      if (stillCurrent()) setOptimisticMessage(null)
    }
  }

  const submitTyped = async (submission: ComposerSubmission) => {
    const { onSubmissionUnsent } = props
    const channelId = props.channel?.id
    const toastNotSent = notSentToast()
    const typed = { submission, requestedChoices: requestedChoices() }
    if (await props.onHoldSubmission?.(typed)) return { clearDraft: true }
    try {
      return await submit(submission)
    } catch (error) {
      if (await onSubmissionUnsent?.(typed, error)) return { clearDraft: true }
      if (onSubmissionUnsent && (surfaceDisposed || props.channel?.id !== channelId))
        toastNotSent(error)
      throw error
    }
  }

  // The opening message of a conversation started from New conversation goes through `submit`, so a
  // lead turn, its model choices and the sealed body behave exactly as for a typed message.
  // A send whose outcome is not acknowledged stays with the host (text, attachments and
  // idempotency key), so sending it again retries the same message instead of creating a second one
  // with a fresh key, even after this view unmounts and remounts.
  // Remembered, so only another message is sent, never the same one because its host updated.
  const openingToSend = createMemo(() => {
    const initial = props.initialSubmission
    return initial && initial.channelId === props.channel?.id ? initial : undefined
  })
  createEffect(openingToSend, (initial) => {
    if (!initial) return
    props.onInitialSubmissionTaken?.(initial.channelId)
    if (initial.fromKeyboard)
      requestAnimationFrame(() => {
        if (focusDropped()) document.getElementById(`composer-${initial.channelId}`)?.focus()
      })
    const picked = initial.requestedChoices ?? {}
    setRequestedChoices(picksOf(picked))
    const toGroup = untrack(isActiveGroup)
    // The host restores the text into this conversation's own draft, even when another
    // conversation is shown by the time the send fails.
    const context = submissionContext()
    const keepDraft = (error?: unknown) => {
      const kept = props.onInitialSubmissionFailed?.(initial.channelId, error)
      // The host forgets the message on a reload; its draft, sent again after one, is still it.
      if (!kept && !toGroup)
        submissionIdentity.retain(
          { channelId: initial.channelId, ...initial.submission, submissionContext: context },
          initial.submission.idempotencyKey
        )
      return kept
    }
    void submit(initial.submission, picked).then(
      (outcome) => {
        if (outcome.clearDraft || outcome.sent) props.onSubmissionSettled?.(initial.channelId)
        else keepDraft()
      },
      (error: unknown) => {
        if (keepDraft(error)) return
        setOpeningFailure({
          channelId: initial.channelId,
          message: composerFailureMessage(error),
        })
      }
    )
  })

  // Suggested tasks wait in the Tasks list, not the transcript (adea#446).
  const transcriptMessages = createMemo(() => transcriptProjection().transcript)
  const outOfOrderAnswers = createMemo(() =>
    isActiveGroup() ? answersOutOfOrder(transcriptMessages()) : undefined
  )
  /** "Answering Dana: who writes the changelog?", for an answer apart from its question. */
  const answeringLine = (messageId: string) => {
    const question = outOfOrderAnswers()?.get(messageId)
    if (!question) return undefined
    const { askerUserId, excerpt } = question
    if (!askerUserId) return 'Answering an earlier message'
    const asker =
      askerUserId === props.currentUserId ? 'you' : (personLabel(askerUserId) ?? 'a teammate')
    return excerpt ? `Answering ${asker}: ${excerpt}` : `Answering ${asker}`
  }
  // Only the newest loaded rows are mounted; older loaded rows are revealed as
  // the reader scrolls up, before older history is fetched.
  const transcriptWindow = createTranscriptWindow(transcriptMessages, (message) => message.id, {
    initial: TRANSCRIPT_INITIAL_ROWS,
    chunk: TRANSCRIPT_REVEAL_ROWS,
  })
  // A reader following the newest message sees only the bottom rows, so the
  // window slides as messages arrive instead of mounting every one of them.
  // The trim waits for the scroller to report the reader still following,
  // which it does once it has pinned the new rows: dropping rows above a view
  // that is at the end keeps it there, while dropping them in the same frame
  // the new rows land reads as the reader scrolling up. Only an arrival arms
  // it, so rows revealed above (scrolling up, a search hit) stay mounted. A
  // hidden view has no layout to keep, so it slides at once.
  let followPending = false
  const followNewest = () => {
    followPending = false
    transcriptWindow.follow(TRANSCRIPT_INITIAL_ROWS)
  }
  // The rows below a restored place, a chunk after each frame drawn.
  createEffect(transcriptWindow.filling, (waiting) => {
    if (!waiting) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => transcriptWindow.fill(TRANSCRIPT_FILL_ROWS))
    })
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  })
  createEffect(
    () => transcriptMessages().at(-1)?.id,
    () => {
      followPending = true
      if (!active() && liveReadingPosition.following) followNewest()
    },
    { defer: true }
  )
  // Format only the mounted window, with one earlier timestamp for the first divider.
  const projectMessageDays = createMemo(() => createTranscriptDays(dayFormatter()))
  const messagesWithDividers = createMemo(() =>
    projectMessageDays()(
      transcriptWindow.shown(),
      transcriptMessages()[transcriptWindow.hidden() - 1]?.createdAt
    )
  )
  // Keyed by message id so a refetched page updates rows in place instead of
  // remounting the whole transcript on every new object identity.
  const transcriptRows = keyedRows(
    messagesWithDividers,
    (entry) => entry.message.id,
    (previous, next) =>
      previous.showDayDivider === next.showDayDivider &&
      previous.dayLabel === next.dayLabel &&
      sameShownMessage(previous.message, next.message)
  )
  let railCache = new Map<string, ChatHistoryRailItem>()
  const railItems = createMemo<readonly ChatHistoryRailItem[]>(
    () => {
      const next = conversationHistoryRailItems(transcriptWindow.shown(), railCache)
      railCache = new Map(next.map((item) => [item.key, item]))
      return next
    },
    { equals: (a, b) => a.length === b.length && a.every((item, index) => item === b[index]) }
  )
  const railShown = () => railItems().length >= CHAT_HISTORY_RAIL_MIN_ITEMS
  // A screen reader reads out what is added to the transcript. Only a new message is news: a
  // conversation as it opens and older history land silently. Counts those landings.
  let landings = 0
  let landed: Readonly<{ channelId?: string; loading: boolean; first?: number }> | undefined
  const landing = createMemo(() => {
    const channelId = shownChannelId()
    const loading = messageQuery.isPending || !pageBelongsToChannel()
    const first = transcriptWindow.shown()[0]?.sequence
    if (
      !landed ||
      landed.channelId !== channelId ||
      landed.loading !== loading ||
      (first !== undefined && landed.first !== undefined && first < landed.first)
    )
      landings += 1
    landed = { channelId, loading, first }
    return landings
  })
  const [heard, setHeard] = createSignal(0)
  createEffect(landing, (count) => {
    const timer = setTimeout(() => setHeard(count), TRANSCRIPT_QUIET_MS)
    return () => clearTimeout(timer)
  })

  // The header: the same bar for every agent (conversation-header.tsx).
  const renderHeader = (channel: Accessor<ChannelSummary>) => {
    const namedTopic = () => directAgent() && channel().title !== DEFAULT_DIRECT_TITLE
    const headerTitle = () =>
      directAgent() && !namedTopic() ? directAgent()!.name : channel().title
    const headerSubtitle = () => {
      const agent = directAgent()
      if (agent) return namedTopic() ? agent.name : 'Direct Conversation'
      if (channel().kind === 'direct_agent') return 'Direct Conversation'
      return channel().kind === 'project' ? 'Project conversation' : 'Group conversation'
    }
    const headerStatus = () => (
      <Show when={directAgent()}>
        {(agent) => (
          <Show
            when={
              isWorkspaceLeadConversation(channel(), directAgent()) && !directAgent()?.external
                ? props.client
                : undefined
            }
            keyed
            fallback={
              <Show
                when={agent().external && openingMessages()}
                fallback={
                  <Show
                    when={agent().external && awaitedExternal()}
                    fallback={<AgentStatusBadge agent={agent()} />}
                  >
                    <StatusChip role="status" tone="pending" label="Working" />
                  </Show>
                }
              >
                <StatusChip role="status" tone="pending" label="Opening" />
              </Show>
            }
          >
            {(client) => (
              <Loading fallback={null}>
                <LeadAgentStatus agent={agent()} client={client} workspaceId={props.workspaceId} />
              </Loading>
            )}
          </Show>
        )}
      </Show>
    )
    // A group's roster has a row of its own, and a one-to-one's agent is the header's picture.
    const headerPeople = () => (
      <Show
        when={
          !(isActiveGroup() && addressing()) &&
          (props.titledByHost ||
            !directAgent() ||
            conversationPeopleRows().length >= AVATAR_GROUP_MIN)
        }
        fallback={props.titledByHost ? <span /> : undefined}
      >
        <ConversationPeople people={conversationPeopleRows()} />
      </Show>
    )
    const headerActions = () => (
      <>
        <Show when={props.onOpenSearch}>
          {(openSearch) => (
            <ActionButton
              variant="ghost"
              size="icon-sm"
              aria-label="Search this conversation"
              tooltip={`Search this conversation (${platformModifierKey()}+F)`}
              tooltipSide="top"
              onClick={() => openSearch()()}
            >
              <Search aria-hidden="true" />
            </ActionButton>
          )}
        </Show>
        <Show when={canAddPeople()}>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            aria-label="Add people or agents"
            tooltip="Add people or agents"
            tooltipSide="top"
            data-conversation-add-people=""
            onClick={() => setAddingPeople(true)}
          >
            <UserPlus aria-hidden="true" />
          </ActionButton>
        </Show>
        <Show when={props.onOpenDetails}>
          {(openDetails) => (
            <ActionButton
              variant="ghost"
              size="icon-sm"
              aria-label="Open conversation details"
              tooltip="Open conversation details"
              tooltipSide="top"
              onClick={() => openDetails()()}
            >
              <Info aria-hidden="true" />
            </ActionButton>
          )}
        </Show>
      </>
    )
    const headerOptions = createMemo<readonly ConversationHeaderOption[]>(() => {
      const { onSaveCopy } = props
      const read = props.unread === false
      return [
        ...(guestSharesAvailable() && props.guestShares
          ? [
              {
                id: 'share',
                label: 'Share with a guest',
                icon: Share2,
                onSelect: () => setSharingWithGuest(true),
              },
            ]
          : []),
        ...(onSaveCopy
          ? [
              {
                id: 'save-copy',
                label: 'Save a copy',
                icon: Download,
                onSelect: () => onSaveCopy(),
              },
            ]
          : []),
        // Mark unread is in the conversation's menu in the sidebar (and its shortcut).
        ...(props.titledByHost
          ? []
          : [
              {
                id: 'mark-read',
                label: read ? 'Already read' : 'Mark read',
                icon: MailCheck,
                disabled: read || latestRootSequence() === 0,
                onSelect: () =>
                  void props.onMarkRead(latestRootSequence()).catch(() => {
                    notifyError('The conversation could not be marked read.', {
                      key: READ_MARK_NOTICE,
                    })
                  }),
              },
            ]),
      ]
    })
    const headerRest = () => (
      <>
        <Show when={isActiveGroup() ? addressing() : undefined}>
          {(value) => (
            <Loading fallback={null}>
              <GroupRoster addressing={value()} />
            </Loading>
          )}
        </Show>
        <Show when={sharingWithGuest() ? props.guestShares : undefined}>
          {(guestShares) => (
            <Loading fallback={null}>
              <GuestShareDialog
                client={props.client}
                workspaceId={props.workspaceId}
                channelId={channel().id}
                title={directAgent() ? directAgent()!.name : channel().title}
                messages={rootMessages()}
                agents={agentById()}
                currentUserId={props.currentUserId}
                linkOrigin={guestShares().linkOrigin}
                onUseSuggestion={(text) =>
                  props.onDraftChange(props.draft.trim() ? `${props.draft}\n\n${text}` : text)
                }
                onClose={() => setSharingWithGuest(false)}
              />
            </Loading>
          )}
        </Show>
        <Show when={addingPeople() && canAddPeople()}>
          <Loading fallback={null}>
            <DirectConversationAddPeople
              agents={props.agents}
              channel={channel()}
              client={props.client}
              currentUserId={props.currentUserId}
              onClose={() => setAddingPeople(false)}
              workspaceId={props.workspaceId}
            />
          </Loading>
        </Show>
      </>
    )
    return (
      <Show
        when={props.titledByHost}
        fallback={
          <ConversationHeader
            agent={directAgent()}
            glyph={directAgent() ? undefined : <Users aria-hidden="true" />}
            title={headerTitle()}
            subtitle={headerSubtitle()}
            status={headerStatus()}
            people={headerPeople()}
            actions={headerActions()}
            options={headerOptions()}
          >
            {headerRest()}
          </ConversationHeader>
        }
      >
        <header class="border-border border-b px-3">
          <div class="flex min-h-11 items-center justify-between gap-3 py-1">
            {headerPeople() ?? <span />}
            <div class="ml-auto flex items-center justify-end gap-1">
              {headerActions()}
              <ConversationOptions options={headerOptions()} />
            </div>
          </div>
          {headerRest()}
        </header>
      </Show>
    )
  }

  return (
    <Show
      when={props.channel}
      // Agent view never parks on an empty conversation page (conversationStranded moves it to
      // the Agents page), so nothing is drawn for the moment before it does.
      fallback={null}
    >
      {(channel) => (
        <ConversationPane
          gutter
          data-conversation-thread-open={props.threadRootMessageId ? 'true' : undefined}
          composer={
            <>
              {/* The rows above the box share its frame, so their edges line up with the input's. */}
              <div data-slot="composer-notices" class={CHAT_INPUT_FRAME_CLASS}>
                <ConversationConnectionNotice
                  state={conversationConnection({
                    stream: workspaceEventStreamStatus(props.workspaceId),
                    refreshFailed: messageQuery.isError,
                    historyShown: messages().length > 0,
                  })}
                  onRetry={() => {
                    retryWorkspaceEventStream(props.workspaceId)
                    void messageQuery.refetch()
                  }}
                />
                <Show
                  when={
                    isExternalAgentConversation(channel(), directAgent()) && props.client
                      ? { client: props.client, agent: directAgent()! }
                      : undefined
                  }
                >
                  {(external) => (
                    <Loading fallback={null}>
                      <ExternalAgentChatStatus
                        client={external().client}
                        workspaceId={props.workspaceId}
                        channelId={openChannelId()}
                        agent={
                          external().agent as AgentSummary & {
                            external: NonNullable<AgentSummary['external']>
                          }
                        }
                        sentKey={
                          externalSent()?.channelId === openChannelId() ? externalSent()!.count : 0
                        }
                        sentMessageId={
                          externalSent()?.channelId === openChannelId()
                            ? externalSent()!.messageId
                            : undefined
                        }
                        onTimelineChange={() => messageQuery.refetch()}
                        onWaitingChange={setExternalWaiting}
                      />
                    </Loading>
                  )}
                </Show>
                <Show
                  when={
                    isWorkspaceLeadConversation(channel(), directAgent()) &&
                    !directAgent()?.external
                  }
                >
                  <Show
                    when={
                      props.showWorkspaceMachinePicker ? props.machineApprovalReview : undefined
                    }
                  >
                    {(review) => <MachineApprovalReviewButton review={review()} />}
                  </Show>
                  <MachineStatusNotice
                    choice={machineSelection(props.workspaceId)?.choice ?? null}
                  />
                </Show>
                <Show when={isActiveGroup() ? openChannelId() : undefined} keyed>
                  {(_channelId) => (
                    <Loading fallback={null}>
                      <GroupAddressingController
                        agents={props.agents}
                        audienceEpoch={audienceEpoch()}
                        channel={channel()}
                        client={props.client}
                        currentUserId={props.currentUserId}
                        draft={props.draft}
                        latestSequence={latestRootSequence()}
                        onReady={setAddressing}
                        onTimelineChange={() => void messageQuery.refetch()}
                        workspaceId={props.workspaceId}
                      />
                      <Show when={addressing()}>
                        {(value) => <GroupRecipientPicker addressing={value()} />}
                      </Show>
                    </Loading>
                  )}
                </Show>
              </div>
              {props.unsent}
              <MessageComposer
                agents={mentionAgents()}
                mentionsIn={isActiveGroup() ? groupMentionsIn : undefined}
                onMention={(agent) => {
                  if (isActiveGroup()) addressing()?.addRecipient(agent.id)
                }}
                artifacts={props.artifacts}
                artifactPager={artifactPager}
                channelId={openChannelId()}
                draft={props.draft}
                onDraftChange={props.onDraftChange}
                onSubmit={submitTyped}
                retained={props.retainedSubmission}
                retainedFailure={
                  openingFailure()?.channelId === openChannelId()
                    ? openingFailure()?.message
                    : undefined
                }
                onRetainedSettled={(channelId) => props.onSubmissionSettled?.(channelId)}
                onSentAway={clearSentDraft}
                submissionContext={submissionContext()}
                voice={props.voice}
                voiceReply={voiceReply()}
                desktopVoiceMode={props.desktopVoiceMode === true}
                controls={
                  <Show
                    when={
                      (isWorkspaceLeadConversation(channel(), directAgent()) &&
                        !directAgent()?.external) ||
                      (isActiveGroup() && addressing()?.canRunLead() !== false)
                        ? props.client
                        : undefined
                    }
                    keyed
                  >
                    {(client) => (
                      // The pills load their machine inventory on their own; until it arrives the
                      // conversation shows without them rather than waiting on the machine.
                      <Loading fallback={null}>
                        {/* The machine pill leads, left of the model pill. */}
                        <Show
                          when={
                            props.showWorkspaceMachinePicker &&
                            isWorkspaceLeadConversation(channel(), directAgent()) &&
                            !directAgent()?.external
                          }
                        >
                          <WorkspaceMachinePicker workspaceId={props.workspaceId} />
                        </Show>
                        {/* Who pays lives in Settings › Machines › Octy; a group's lead runs its own models. */}
                        <Show when={!isActiveGroup()}>
                          <LeadTurnModelChoices
                            client={client}
                            workspaceId={props.workspaceId}
                            choices={requestedChoices()}
                            onChange={setRequestedChoices}
                          />
                        </Show>
                      </Loading>
                    )}
                  </Show>
                }
                footer={
                  <Show
                    when={
                      isWorkspaceLeadConversation(channel(), directAgent()) &&
                      !directAgent()?.external
                        ? props.client
                        : undefined
                    }
                    keyed
                  >
                    {(client) => (
                      <Loading fallback={null}>
                        <LeadTurnSetupLine client={client} workspaceId={props.workspaceId} />
                      </Loading>
                    )}
                  </Show>
                }
              />
            </>
          }
          header={renderHeader(channel)}
          thread={threadColumn()}
        >
          {/* With Tasks open, the thread opens there at the sidebar's width, not as a column. */}
          <Show when={props.threadRootMessageId ? threadHost() : undefined}>
            {(host) => <Portal mount={host()}>{threadPanel()}</Portal>}
          </Show>
          <div
            class={cn(
              '@container/chat-thread relative flex min-h-0 flex-1 flex-col',
              railShown() && CHAT_HISTORY_RAIL_GUTTER
            )}
            data-chat-thread=""
          >
            <MessageScroller
              data-conventional-transcript=""
              gutter
              ref={setTranscript}
              resetKey={openChannelId()}
              hasOlder={transcriptWindow.hidden() > 0 || olderBefore() !== undefined}
              loadingOlder={loadingOlder()}
              onLoadOlder={() => (transcriptWindow.reveal() ? undefined : loadOlder())}
              initialReadingPosition={
                cachedTranscript(
                  props.workspaceId,
                  audienceEpoch(),
                  props.currentUserId,
                  openChannelId()
                )?.readingPosition
              }
              onReadingPositionChange={(position) => {
                // The engine's identity reset re-pins the outgoing transcript to
                // the bottom and reports that synthesized position before this
                // component's channel-switch effect has saved the reader's place.
                // Reports that arrive while the channel prop has already moved on
                // are internal repositioning, not reader intent — drop them or
                // the switch-away save captures a bottom pin instead of where
                // the reader actually was.
                if (props.channel?.id !== loadedChannelId) return
                liveReadingPosition = position
                if (followPending && position.following) {
                  // After the frame: the scroller is mid-pin while it reports.
                  requestAnimationFrame(() => {
                    if (!followPending) return
                    followPending = false
                    if (!liveReadingPosition.following) return
                    // A row that landed since the report is not pinned yet, so the view is short
                    // of the end: a trim now reads as scrolling up. The next report trims.
                    const view = transcript()
                    if (view && view.scrollHeight - view.scrollTop - view.clientHeight > 2)
                      followPending = true
                    else followNewest()
                  })
                }
              }}
              role="log"
              aria-live={heard() === landing() ? 'polite' : 'off'}
              aria-label={`${directAgent()?.name ?? channel().title} message history`}
              onScroll={(event) => {
                liveReadingPosition = {
                  top: event.currentTarget.scrollTop,
                  following: liveReadingPosition.following,
                }
              }}
            >
              <>
                <Show when={openingMessages()}>
                  <LoadingSkeleton label="Loading messages" shape="chat" count={2} class="my-4" />
                </Show>
                <Show when={messageQuery.isError && !messages().length}>
                  <WorkspaceError
                    error={messageQuery.error}
                    retry={() => void messageQuery.refetch()}
                  />
                </Show>
                <Show
                  when={
                    !messageQuery.isPending &&
                    !messageQuery.isError &&
                    pageBelongsToChannel() &&
                    !transcriptMessages().length &&
                    olderBefore() === undefined &&
                    !shownOptimisticMessage()
                  }
                  fallback={
                    <>
                      <For each={transcriptRows()}>
                        {(entry) => (
                          <>
                            <Show when={entry.item().showDayDivider}>
                              <MessageDayDivider label={entry.item().dayLabel} role="separator" />
                            </Show>
                            <MessageRow
                              agents={agentById()}
                              artifacts={artifactById()}
                              answering={answeringLine(entry.item().message.id)}
                              currentUserId={rowReader()}
                              message={entry.item().message}
                              personLabel={writerLabel(entry.item().message)}
                              notSent={notSent().has(entry.item().message.id)}
                              retry={retryOf(entry.item().message.id)}
                              highlighted={entry.item().message.id === props.searchTargetMessageId}
                              onOpenTask={props.onOpenTask}
                              onOpenThread={props.onThreadChange}
                              onThreadIntent={prefetchThread}
                              privateContent={props.privateContent}
                              rowSizes={rowSizes}
                              voice={props.voice}
                              task={
                                entry.item().message.taskId
                                  ? taskById().get(entry.item().message.taskId!)
                                  : undefined
                              }
                              turns={
                                addressing() &&
                                (entry.item().message.hasGroupAddressRequest ||
                                  addressing()?.activeMessageIds().has(entry.item().message.id)) ? (
                                  <Loading fallback={null}>
                                    <MessageTurns
                                      addressing={addressing()!}
                                      messageId={entry.item().message.id}
                                      hasRequest={entry.item().message.hasGroupAddressRequest}
                                    />
                                  </Loading>
                                ) : undefined
                              }
                            />
                          </>
                        )}
                      </For>
                      <Show when={shownOptimisticMessage()}>
                        {(message) => (
                          <MessageRow
                            agents={agentById()}
                            artifacts={artifactById()}
                            message={message()}
                            onOpenTask={props.onOpenTask}
                            onOpenThread={props.onThreadChange}
                            onThreadIntent={prefetchThread}
                            pending
                            privateContent={props.privateContent}
                          />
                        )}
                      </Show>
                    </>
                  }
                >
                  {/* A conversation with no message yet reads like a new one: the question alone. */}
                  <div class="flex min-h-full items-center justify-center px-4 py-10">
                    <Heading as="h2" size="title" class="text-center">
                      What should we work on?
                    </Heading>
                  </div>
                </Show>
                <Show when={awaitedExternal()}>
                  {(awaited) => (
                    <div aria-live="off" class="mx-auto w-full max-w-3xl py-2">
                      <Loading fallback={null}>
                        <ExternalAgentWaitingRow
                          name={awaited().agent.name}
                          avatar={agentAvatarSrc(awaited().agent)}
                          phase={awaited().phase}
                          since={awaited().since}
                          workingText={awaited().workingText}
                        />
                      </Loading>
                    </div>
                  )}
                </Show>
                {/* The turn under way is the end of the conversation: its state, payer, approvals and work
                scroll with the messages instead of growing over them beside the composer. Its clocks
                and progress are not messages, so the log does not announce them. */}
                <Show
                  when={
                    isWorkspaceLeadConversation(channel(), directAgent()) &&
                    !directAgent()?.external
                  }
                >
                  <div
                    data-slot="conversation-turn"
                    aria-live="off"
                    class={cn('flex min-w-0 flex-col gap-2', CHAT_INPUT_FRAME_CLASS)}
                  >
                    <Show when={props.client} keyed>
                      {(client) => (
                        <Loading fallback={null}>
                          <LeadTurnControls
                            client={client}
                            workspaceId={props.workspaceId}
                            channelId={openChannelId()}
                            audienceEpoch={audienceEpoch()}
                            receipt={leadReceipt()}
                            sent={leadReceipt() !== null}
                            newestUserMessageId={newestUserMessageId()}
                            answeredMessageId={answeredMessageId()}
                            sentAt={(messageId) =>
                              messages().find(({ id }) => id === messageId)?.createdAt
                            }
                            onTimelineChange={() => void messageQuery.refetch()}
                            onSendRefused={sendRefused}
                            onSendAgain={sendAgain}
                            onTurnChange={setShownLeadTurn}
                            agentAvatar={directAgent() && (agentAvatarSrc(directAgent()) ?? '')}
                          />
                        </Loading>
                      )}
                    </Show>
                    {/* What the agent proposed to remember in this chat, for the person's review. */}
                    <Show
                      when={
                        props.client && directAgent()?.keepsMemory ? directAgent()!.id : undefined
                      }
                      keyed
                    >
                      {/* Keyed on the Agent's id: a re-read list of the same Agents keeps the card. */}
                      {(agentId) => (
                        <Loading fallback={null}>
                          <AgentMemoryReviewCard
                            service={agentMemoryService(props.client!, () => props.workspaceId)}
                            agentId={agentId}
                            agentName={directAgent()?.name ?? ''}
                            channelId={openChannelId()}
                            refreshKey={`${shownLeadTurn()?.intentId ?? ''}:${shownLeadTurn()?.state ?? ''}`}
                          />
                        </Loading>
                      )}
                    </Show>
                  </div>
                </Show>
              </>
            </MessageScroller>
            <Show when={railShown()}>
              <Loading fallback={null}>
                <ChatHistoryRail
                  items={railItems}
                  scroller={transcript}
                  class="@max-[26rem]/chat-thread:hidden"
                />
              </Loading>
            </Show>
          </div>
        </ConversationPane>
      )}
    </Show>
  )
}
