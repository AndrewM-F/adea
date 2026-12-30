import type {
  AgentHqApiClient,
  ApiAddressedTurn,
  ApiGroupAddressRequest,
  ApiRequestedPayer,
} from '@adea-ai/api-client'
import {
  settledConversationPage,
  settledData,
  useAddressedTurnsQuery,
  useAddressTurnMutation,
  useCancelAddressedTurnMutation,
  useRefreshChannels,
  useSetGroupSelectionMutation,
  useWorkspaceListQuery,
  useWorkspaceMembersQuery,
  isLiveAddressedTurn,
  type AddressedTurnReplay,
} from '@adea-ai/data'
import type {
  AgentSummary,
  ChannelSummary,
  ConversationParticipantRef,
  WorkspaceMemberSummary,
} from '@adea-ai/types'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  onSettled,
  Show,
  type Accessor,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import {
  addressedTurnFailure,
  addressingMode,
  audienceLabel,
  canAskGroupAgents,
  EXTERNAL_NOT_OWNER_COPY,
  LEAD_RUN_NOT_PERMITTED_COPY,
  createAddressingQueue,
  FIRST_DISPATCH_REVISION,
  groupParticipants,
  qualifyAgent,
  qualifyContext,
  qualifyTurnAgent,
  silentAgentReason,
  turnOrigin,
  turnPresentation,
  type AddressingIntent,
  type AddressingMode,
  type QualifiedAgent,
} from './addressed-turn-model'
import { keepFocus } from './keep-focus'
import { agentAvatarSrc } from './agent-avatars'
import { ExternalAgentWaitingRow } from './external-agent-waiting'
import { ConversationAvatar } from './conversation-avatar'
import { AVATAR_GROUP_MAX, AvatarGroupRest } from './conversation-people'
import { accountPhoto } from './account-profile'
import type {
  GroupAudienceContext,
  GroupGrantActions,
  GroupRosterSaveRequest,
} from './group-audience'
import { GroupLeadTurnRun } from './group-lead-turn-run'
import { draftMentions, groupMentionAgents, mentionRefs } from './group-mentions'
import { CONNECT_OWN_MACHINE_COPY, machineSelection } from './machine-selection'
import { settingsSectionHash } from './settings-section'
import { createStandingToast, type StandingToast } from './standing-toast'
import { createWithdrawnTurnStopper } from './withdrawn-turns'

// The manage dialog loads from the module that holds every group dialog, only once someone opens it.
const GroupManageDialog = lazy(
  () =>
    import('./create-workspace-dialogs').then((module) => ({ default: module.GroupManageDialog })),
  { dismiss: (props) => props.onClose() }
)

const shortId = (id: string) => id.replaceAll('-', '').slice(0, 8)

/**
 * The group's people, named from the workspace's member list: the signed-in person reads as "You", a repeated
 * display name gains the member's role and then a short id, and a person the list does not know is "Member".
 */
function groupHumans(
  participants: ChannelSummary['participants'],
  members: readonly WorkspaceMemberSummary[],
  currentUserId: string | undefined
) {
  const known = new Map(members.map((member) => [member.userId, member]))
  const people = participants.flatMap((participant) => {
    if (participant.kind !== 'user') return []
    const member = known.get(participant.userId)
    return [{ member, userId: participant.userId }]
  })
  const named = (name: string) =>
    people.filter(({ member }) => member?.displayName?.trim() === name).length
  return people.map(({ member, userId }) => {
    if (userId === currentUserId) return { key: userId, label: 'You', self: true }
    const name = member?.displayName?.trim()
    if (!member || !name) return { key: userId, label: `Member ${shortId(userId)}` }
    if (named(name) < 2) return { key: userId, label: name }
    const withRole = `${name} · ${member.role}`
    const same = people.filter(
      (other) => other.member?.displayName?.trim() === name && other.member.role === member.role
    ).length
    return { key: userId, label: same < 2 ? withRole : `${withRole} · ${shortId(userId)}` }
  })
}

type CancelState = Readonly<{ status: 'pending' | 'done' | 'failed'; text: string | null }>

/**
 * What the group surface needs from addressed turns. One object per mounted group conversation; the
 * controller below owns the queries, the in-session address queue and the cancel state.
 */
export type GroupAddressing = Readonly<{
  /** Trigger messages that have turns or undelivered requests to show. */
  activeMessageIds: Accessor<ReadonlySet<string>>
  /**
   * Addresses a just-sent message's recipients. A payer pick rides on each request, so the lead turn
   * it admits is held to that payer exactly like a direct lead turn.
   */
  address: (
    triggerMessageId: string,
    agentIds: readonly string[],
    requestedPayer?: ApiRequestedPayer
  ) => Promise<void>
  /**
   * Re-admits a recipient whose admission failed. After a reload the queue is empty, so the payer
   * comes from the retained address request; Adea also holds the admission to that payer.
   */
  retryAdmission: (
    triggerMessageId: string,
    agentId: string,
    requestedPayer?: ApiRequestedPayer
  ) => Promise<void>
  readAddressRequest: (messageId: string) => Promise<ApiGroupAddressRequest | null>
  audienceEpoch: Accessor<number>
  requestRevision: Accessor<number>
  cancel: (turnId: string) => Promise<void>
  cancelStates: Accessor<Readonly<Record<string, CancelState>>>
  /** False when the replay stopped at its page cap: newer turns exist that were not read. */
  complete: Accessor<boolean>
  currentUserId: Accessor<string | undefined>
  dismiss: (key: string) => void
  /** The read failed and nothing is held for this conversation yet. */
  failed: Accessor<boolean>
  /** The group's people as the server holds them, named from the workspace's member list. */
  humans: Accessor<readonly Readonly<{ key: string; label: string; self?: boolean }>[]>
  intents: Accessor<readonly AddressingIntent[]>
  loaded: Accessor<boolean>
  mode: Accessor<AddressingMode>
  qualify: (turn: ApiAddressedTurn) => QualifiedAgent
  qualifyIntent: (intent: AddressingIntent) => QualifiedAgent
  recipients: Accessor<readonly string[]>
  refresh: () => void
  retry: (key: string) => Promise<void>
  /** The latest refresh failed; the turns shown are the last ones read. */
  stale: Accessor<boolean>
  /** The server says this reader can no longer read the turns; none are kept or shown. */
  unavailable: Accessor<boolean>
  roster: Accessor<readonly QualifiedAgent[]>
  /** What the manage dialog needs: the live group, the tenant's choices and how to save a roster. */
  manage: Readonly<{
    audience: Accessor<GroupAudienceContext>
    channel: Accessor<ChannelSummary>
    refresh: () => void
    save: (request: GroupRosterSaveRequest) => Promise<ChannelSummary>
    /** Standing, revoke, share and foreign-Agent candidates, bound to the group routes. */
    grants: GroupGrantActions
  }>
  setRecipients: (agentIds: readonly string[]) => void
  /**
   * One of the group's Agents was picked from the @ list. The message asks it for as long as its
   * name stays in the text, and the next message does not.
   */
  addRecipient: (agentId: string) => void
  /** The Agents the @ list offers: the group's, less the ones this person cannot ask. */
  mentionAgents: Accessor<readonly AgentSummary[]>
  /** The Agents a text names with @, as the message that carries it addresses them. */
  mentionsIn: (text: string) => readonly ConversationParticipantRef[]
  /** Names in the draft that several Agents share, where the person has not said which they mean. */
  ambiguousMentions: Accessor<readonly string[]>
  /**
   * Every addressed Agent takes its own turn (a group kept on the person's own machine), rather
   * than only the group's lead. Such a group is managed from where it lives, not here.
   */
  everyAgentRuns: Accessor<boolean>
  /**
   * Whether this person can ask an Agent: one that lives with a provider answers on the account of
   * whoever linked it, so only they can (the server refuses anyone else).
   */
  canAsk: (agentId: string) => boolean
  /** Why an Agent of the group does not answer when asked, or null when it does. */
  silentReason: (agentId: string) => string | null
  /** Whether an Agent keeps one memory across every chat it is in (one that lives with a provider). */
  sharesMemory: (agentId: string) => boolean
  turns: Accessor<readonly ApiAddressedTurn[]>
  agentAvatar: (agentId: string) => string | undefined
  audience: Accessor<string>
  /** What someone who wrote here is called, also after they left; undefined when nothing names them. */
  personLabel: (userId: string) => string | undefined
  /**
   * Whether the signed-in member may ask the group's lead to run: an owner or admin, or a member
   * whose own computer runs it; null until the member list is read. The server re-checks on every
   * request.
   */
  canRunLead: Accessor<boolean | null>
  /** A plain member with no computer of their own here yet, who could connect one. */
  offersOwnMachine: Accessor<boolean>
  /** Whether this view asked for the turn, so it is prepared by itself instead of on a press. */
  askedHere: (turn: Pick<ApiAddressedTurn, 'agentId' | 'triggerMessageId'>) => boolean
  /** What the addresser's own admitted turn runs against: the same client and scope as a 1:1 lead. */
  leadTurnHost: Readonly<{
    client: AgentHqApiClient
    workspaceId: string
    channelId: Accessor<string>
  }>
}>

/** Renders nothing. Runs the group's queries and hands the surface one `GroupAddressing`. */
export function GroupAddressingController(props: {
  agents: readonly AgentSummary[]
  audienceEpoch: number
  channel: ChannelSummary
  client: AgentHqApiClient
  currentUserId?: string
  /** The message being written: an @name in it addresses that Agent. */
  draft?: string
  /** The newest root message sequence; a new message can supersede live turns, so it triggers a read. */
  latestSequence: number
  onReady: (value: GroupAddressing | undefined) => void
  /** Called when an addressed Agent answers, so the transcript shows the answer. */
  onTimelineChange?: () => void
  workspaceId: string
}) {
  const workspaces = useWorkspaceListQuery(props.client)
  const turnsQuery = useAddressedTurnsQuery(
    props.client,
    () => props.workspaceId,
    () => props.channel.id
  )
  const addressMutation = useAddressTurnMutation(
    () => props.client,
    () => props.workspaceId,
    () => props.channel.id
  )
  const cancelMutation = useCancelAddressedTurnMutation(
    () => props.client,
    () => props.workspaceId,
    () => props.channel.id
  )
  // A failed background refresh puts the query in its error state, which settledConversationPage hides.
  // The turns last read for this audience are still the best account there is, so they stay shown (with
  // their Cancel buttons) and an alert says the refresh failed. A replaced audience never shows them.
  const lastRead = createMemo(
    (kept?: AddressedTurnReplay) => settledConversationPage(turnsQuery, props.audienceEpoch) ?? kept
  )
  const page = () => {
    const fresh = settledConversationPage(turnsQuery, props.audienceEpoch)
    if (fresh) return fresh
    const kept = lastRead()
    return kept?.conversationAudienceEpoch === props.audienceEpoch ? kept : undefined
  }
  const turns = () => page()?.turns ?? []
  const context = createMemo(() => qualifyContext(props.agents, settledData(workspaces) ?? []))
  const roster = createMemo(() =>
    groupParticipants({ channel: props.channel, context: context(), turns: turns() })
  )
  const membersQuery = useWorkspaceMembersQuery(props.client, () => props.workspaceId)
  const setParticipants = useSetGroupSelectionMutation(props.client, () => props.workspaceId)
  const refreshChannels = useRefreshChannels(() => props.workspaceId)
  const audienceContext = createMemo<GroupAudienceContext>(() => ({
    agentHomes: new Map(
      roster().flatMap(({ agentId, workspaceId }) =>
        workspaceId ? [[agentId, workspaceId] as const] : []
      )
    ),
    agents: props.agents,
    currentUserId: props.currentUserId,
    members: settledData(membersQuery)?.members,
    workspaceId: props.workspaceId,
    workspaces: settledData(workspaces) ?? [],
  }))
  const humans = createMemo(() =>
    groupHumans(
      props.channel.participants,
      settledData(membersQuery)?.members ?? [],
      props.currentUserId
    )
  )
  const [chosen, setChosen] = createSignal<readonly string[]>([])
  // A recipient who left the roster since it was chosen is not addressed.
  const ownRole = () =>
    settledData(membersQuery)?.members.find((member) => member.userId === props.currentUserId)?.role
  const machines = () => machineSelection(props.workspaceId)
  const canRunLead = createMemo(() =>
    canAskGroupAgents(ownRole(), machines()?.choice?.reason === 'own_machine')
  )
  const canAsk = (agentId: string) => {
    const owner = context().agents.get(agentId)?.external?.ownerUserId
    return owner === undefined || owner === props.currentUserId
  }
  const everyAgentRuns = () => props.channel.groupTurns === 'every_addressed_agent'
  const silentReason = (agentId: string) =>
    everyAgentRuns() ? null : silentAgentReason(context().agents.get(agentId), props.workspaceId)
  // A member who cannot ask the lead to run addresses no one, so nothing is recorded as "Not started".
  const mentionAgents = createMemo(() =>
    canRunLead() === false
      ? []
      : groupMentionAgents(props.channel, props.agents).filter(({ id }) => canAsk(id))
  )
  const chosenHere = createMemo(() => {
    if (canRunLead() === false) return []
    const present = new Set(roster().map(({ agentId }) => agentId))
    return chosen().filter((agentId) => present.has(agentId) && canAsk(agentId))
  })
  // Which of several same-named Agents the @ list's pick meant, while the draft still names it.
  const [picked, setPicked] = createSignal<readonly string[]>([])
  const mentionsOf = (text: string) =>
    draftMentions(text, mentionAgents(), new Set([...picked(), ...chosenHere()]))
  const named = createMemo(() => mentionsOf(props.draft ?? ''))
  createEffect(
    () => named().agentIds.join(),
    (ids) => {
      const still = new Set(ids.split(','))
      setPicked((current) =>
        current.every((id) => still.has(id)) ? current : current.filter((id) => still.has(id))
      )
    }
  )
  const recipients = createMemo(() => [...new Set([...chosenHere(), ...named().agentIds])])
  const mode = createMemo(() =>
    addressingMode(roster().filter(({ agentId }) => recipients().includes(agentId)))
  )
  const [intents, setIntents] = createSignal<readonly AddressingIntent[]>([])
  const [requestRevision, setRequestRevision] = createSignal(0)
  const queue = createAddressingQueue({
    onChange: (next) => {
      setIntents(next)
      setRequestRevision((value) => value + 1)
    },
    send: async (input) => {
      const agent = context().agents.get(input.agentId)
      // A machine takes one turn per message id, so an Agent beside the lead gets the message's
      // prompt sealed again for it.
      const ownPrompt = !everyAgentRuns() && agent?.runsLeadTurns && !agent.isWorkspaceLead
      return addressMutation.mutateAsync(
        ownPrompt
          ? {
              ...input,
              promptSealed: await props.client.sealAgentPrompt(
                props.workspaceId,
                input.triggerMessageId
              ),
            }
          : input
      )
    },
  })
  // The asks made from this view, kept after their delivery settles: an admitted turn among them
  // prepares by itself, as a 1:1 turn just sent does. A turn read back later waits for the person.
  const [asked, setAsked] = createSignal<ReadonlySet<string>>(new Set())
  const markAsked = (triggerMessageId: string, agentIds: readonly string[]) =>
    setAsked(
      (current) => new Set([...current, ...agentIds.map((id) => `${triggerMessageId}:${id}`)])
    )
  const [cancelStates, setCancelStates] = createSignal<Readonly<Record<string, CancelState>>>({})
  const setCancelState = (turnId: string, state: CancelState) =>
    setCancelStates((current) => ({ ...current, [turnId]: state }))

  const activeMessageIds = createMemo(
    () =>
      new Set([
        ...turns().map(({ triggerMessageId }) => triggerMessageId),
        ...intents().map(({ triggerMessageId }) => triggerMessageId),
      ])
  )
  const api: GroupAddressing = {
    activeMessageIds,
    audienceEpoch: () => props.audienceEpoch,
    requestRevision,
    readAddressRequest: (messageId) =>
      props.client
        .getGroupAddressRequest(props.workspaceId, props.channel.id, messageId)
        .then((result) => result.groupAddressRequest),
    address: (triggerMessageId, agentIds, requestedPayer) => {
      markAsked(triggerMessageId, agentIds)
      return queue.enqueue(
        agentIds.map((agentId) => ({
          agentId,
          dispatchRevision: FIRST_DISPATCH_REVISION,
          ...(requestedPayer ? { requestedPayer } : {}),
          triggerMessageId,
        }))
      )
    },
    askedHere: (turn) => asked().has(`${turn.triggerMessageId}:${turn.agentId}`),
    retryAdmission: async (triggerMessageId, agentId, requestedPayer) => {
      markAsked(triggerMessageId, [agentId])
      const existing = queue
        .intents()
        .find(
          (entry) =>
            entry.triggerMessageId === triggerMessageId &&
            entry.agentId === agentId &&
            entry.dispatchRevision === FIRST_DISPATCH_REVISION
        )
      if (existing?.status === 'failed') {
        if (existing.failure?.retryable) await queue.retry(existing.key)
      } else if (!existing) {
        await queue.enqueue([
          {
            triggerMessageId,
            agentId,
            dispatchRevision: FIRST_DISPATCH_REVISION,
            ...(requestedPayer ? { requestedPayer } : {}),
          },
        ])
      }
    },
    agentAvatar: (agentId) => agentAvatarSrc(context().agents.get(agentId)),
    audience: () => audienceLabel(props.channel.visibility),
    canRunLead,
    offersOwnMachine: () => canRunLead() === false && machines()?.ownMachineOffered === true,
    leadTurnHost: {
      get client() {
        return props.client
      },
      get workspaceId() {
        return props.workspaceId
      },
      channelId: () => props.channel.id,
    },
    cancel: async (turnId) => {
      setCancelState(turnId, { status: 'pending', text: null })
      try {
        const result = await cancelMutation.mutateAsync(turnId)
        setCancelState(turnId, {
          status: 'done',
          text: result.runtimeCancelRequested
            ? 'Cancellation was requested from the runtime.'
            : 'Cancelled. The runtime was not holding this turn.',
        })
      } catch (error) {
        setCancelState(turnId, {
          status: 'failed',
          text: addressedTurnFailure(error, 'cancel').text,
        })
      }
    },
    cancelStates,
    complete: () => page()?.complete ?? true,
    currentUserId: () => props.currentUserId,
    dismiss: queue.dismiss,
    failed: () => turnsQuery.isError && !page(),
    stale: () => turnsQuery.isError && Boolean(page()),
    unavailable: () => page()?.unavailable === true,
    humans,
    personLabel: (userId) =>
      humans().find(({ key }) => key === userId)?.label ??
      (settledData(membersQuery)
        ?.members.find((member) => member.userId === userId)
        ?.displayName?.trim() ||
        undefined),
    intents,
    loaded: () => Boolean(page()),
    manage: {
      audience: audienceContext,
      channel: () => props.channel,
      refresh: refreshChannels,
      save: (request) =>
        setParticipants
          .mutateAsync({
            channelId: props.channel.id,
            expectedVersion: request.expectedVersion,
            selection: request.selection,
          })
          .then((result) => result.channel),
      grants: {
        listForeignAgents: async () => {
          // Other workspaces this account belongs to; the server lists Agents only from those it
          // administers, and a listing never enlists.
          const others = (settledData(workspaces) ?? [])
            .map(({ id }) => id)
            .filter((id) => id !== props.workspaceId)
            .slice(0, 16)
          if (others.length === 0) return []
          const listing = await props.client.listGroupAgentCandidates(props.workspaceId, others)
          return listing.status === 'available' ? listing.candidates : []
        },
        readStanding: async () =>
          (await props.client.getGroupStanding(props.workspaceId, props.channel.id)).standing
            .members,
        revoke: (participant, scope) =>
          props.client.revokeGroupGrant(props.workspaceId, props.channel.id, participant, scope),
        share: (participant, expiresInMs) =>
          props.client.shareGroupHistory(props.workspaceId, props.channel.id, {
            expiresInMs,
            participant,
            scope: 'earlier_history',
          }),
      },
    },
    mode,
    // As the roster names it, which tells two of one name apart.
    qualify: (turn) => {
      const agent = qualifyTurnAgent(turn, context())
      const listed = roster().find(({ agentId }) => agentId === turn.agentId)
      return listed && listed.workspaceId === agent.workspaceId ? listed : agent
    },
    qualifyIntent: (intent) =>
      roster().find(({ agentId }) => agentId === intent.agentId) ??
      qualifyAgent(intent.agentId, null, context()),
    recipients,
    refresh: () => void turnsQuery.refetch(),
    retry: queue.retry,
    roster,
    // One the draft names is addressed by its name there, not kept for the next message.
    setRecipients: (agentIds) =>
      setChosen((current) =>
        agentIds.filter((id) => current.includes(id) || !named().agentIds.includes(id))
      ),
    addRecipient: (agentId) =>
      setPicked((current) => (current.includes(agentId) ? current : [...current, agentId])),
    mentionAgents,
    mentionsIn: (text) => mentionRefs(mentionsOf(text)),
    ambiguousMentions: () => named().ambiguous,
    everyAgentRuns,
    canAsk,
    silentReason,
    sharesMemory: (agentId) => context().agents.get(agentId)?.external?.sharedContext === true,
    turns,
  }

  // An Agent's answer is published to the conversation when its turn settles: show it.
  createEffect(
    () => turns().filter((turn) => turn.state === 'responded').length,
    (answered, previous) => {
      if (previous !== undefined && answered > previous) props.onTimelineChange?.()
    }
  )

  // A turn this person withdrew still runs on the machine until it is told to stop. A group kept on
  // this computer stops it as part of the cancel.
  const stopWithdrawn = createWithdrawnTurnStopper({
    stop: async (intentId) =>
      (await props.client.cancelLeadTurn(props.workspaceId, intentId)).leadTurn,
    read: async (intentId) =>
      (await props.client.getLeadTurnStatus(props.workspaceId, intentId)).leadTurn,
    answered: () => void turnsQuery.refetch(),
  })
  createEffect(
    () => ({
      list: props.channel.groupTurns === 'every_addressed_agent' ? [] : turns(),
      userId: props.currentUserId,
    }),
    ({ list, userId }) => stopWithdrawn(list, userId)
  )

  // A new human message supersedes live turns in the same transaction as the post: read again.
  createEffect(
    () => props.latestSequence,
    () => void turnsQuery.refetch(),
    { defer: true }
  )
  // Reconnect: re-read the committed turns and retry what never reached the server. A retried request
  // is identical, and the server answers a repeat with the turn it already holds.
  const reconnect = () => {
    void turnsQuery.refetch()
    void queue.retryTransient()
  }
  onSettled(() => {
    window.addEventListener('online', reconnect)
    props.onReady(api)
    return () => {
      window.removeEventListener('online', reconnect)
      props.onReady(undefined)
    }
  })
  return null
}

/** The group header: who is in it, in which workspace, for which audience, and who the next message addresses. */
export function GroupRoster(props: { addressing: GroupAddressing }) {
  const [managing, setManaging] = createSignal(false)
  // Past the most the header draws, a count names the rest, so a large group leaves the transcript
  // its room.
  const rest = createMemo(() => [
    ...props.addressing.humans().slice(AVATAR_GROUP_MAX),
    ...props.addressing.roster().slice(AVATAR_GROUP_MAX),
  ])
  return (
    <nav
      class="flex min-w-0 flex-wrap items-center justify-center gap-x-4 gap-y-1 pb-1 @max-md/conversation-header:justify-start"
      aria-label="People in this conversation"
    >
      {/* Everyone as one overlapping avatar group (shadcn AvatarGroup); names are in the tooltips. */}
      <ul class="flex flex-wrap items-center justify-center -space-x-2" data-avatar-group="">
        <For each={props.addressing.humans().slice(0, AVATAR_GROUP_MAX)}>
          {(human) => (
            <li
              class="ring-card rounded-full ring-2"
              aria-label={human.label}
              title={human.label}
              data-group-human=""
            >
              <ConversationAvatar kind="user" avatarRef={human.self ? accountPhoto() : undefined} />
              <span class="sr-only">{human.label}</span>
            </li>
          )}
        </For>
        <For each={props.addressing.roster().slice(0, AVATAR_GROUP_MAX)}>
          {(agent) => {
            const name = () => agent.name ?? `Agent ${agent.agentId.slice(0, 8)}`
            return (
              <li
                class="ring-card rounded-full ring-2"
                aria-label={agent.label}
                title={`${name()} · ${agent.workspaceLabel}`}
              >
                <ConversationAvatar
                  kind="agent"
                  avatarRef={props.addressing.agentAvatar(agent.agentId)}
                />
                <span class="sr-only">
                  {name()} {agent.workspaceLabel}
                </span>
              </li>
            )
          }}
        </For>
        <Show when={rest().length > 0}>
          <AvatarGroupRest
            count={rest().length}
            names={rest()
              .map(({ label }) => label)
              .join(', ')}
          />
        </Show>
      </ul>
      <For
        each={props.addressing
          .roster()
          .filter(({ agentId }) => props.addressing.sharesMemory(agentId))}
      >
        {(agent) => (
          <Text variant="caption" tone="muted" data-group-shared-memory="">
            {agent.name ?? agent.label}: Shares one memory across chats. Asking it sends recent
            messages here to its provider.
          </Text>
        )}
      </For>
      <Text variant="caption" tone="muted">
        Audience: {props.addressing.audience()}
      </Text>
      {/* The composer says the same just above the message, so a narrow pane keeps it for screen readers. */}
      <Text
        variant="caption"
        tone="muted"
        class="@max-md/conversation-header:sr-only"
        data-addressing-mode={props.addressing.mode().kind}
      >
        Next message: {props.addressing.mode().label}
      </Text>
      <Show when={!props.addressing.everyAgentRuns()}>
        <Button size="xs" variant="outline" onClick={() => setManaging(true)}>
          Manage group
        </Button>
      </Show>
      <Show when={managing()}>
        <Loading fallback={null}>
          <GroupManageDialog
            audience={props.addressing.manage.audience()}
            channel={props.addressing.manage.channel()}
            grants={props.addressing.manage.grants}
            onClose={() => setManaging(false)}
            onSave={props.addressing.manage.save}
            onStale={props.addressing.manage.refresh}
            open
          />
        </Loading>
      </Show>
    </nav>
  )
}

/** Opens Settings › Machines, where Add machine pairs this person's own computer. */
/** Opens Settings › Machines, where this person's own computer is approved. */
function openOwnMachines() {
  const hash = settingsSectionHash('machines')
  if (globalThis.location && globalThis.location.hash !== hash) globalThis.location.hash = hash
}

/** Chooses who the next message addresses. Nothing is addressed unless an Agent is chosen here. */
export function GroupRecipientPicker(props: { addressing: GroupAddressing }) {
  const addressing = () => props.addressing
  // A problem reading the addressed turns is a toast for as long as it lasts, so the composer
  // keeps its place; the way to read them again is a button on the picker's own row.
  const readProblem = (): (StandingToast & { retry: string }) | undefined => {
    const current = addressing()
    if (current.failed())
      return {
        tone: 'error',
        title: 'Addressed turns could not be read, so their status is not shown.',
        retry: 'Retry',
      }
    if (current.unavailable())
      return {
        tone: 'info',
        title: 'Addressed turns are no longer available to you, so none are shown.',
        retry: 'Read again',
      }
    if (current.stale())
      return {
        tone: 'error',
        title:
          'Addressed turns could not be refreshed. What is shown is from the last read and may be out of date.',
        retry: 'Retry',
      }
    if (current.loaded() && !current.complete())
      return {
        tone: 'info',
        title:
          'The addressed turn list may be incomplete or out of order. Read it again to refresh it.',
        retry: 'Read again',
      }
    return undefined
  }
  createStandingToast(() => {
    const problem = readProblem()
    return problem && { tone: problem.tone, title: problem.title }
  })
  const readAgain = () => (
    <Show when={readProblem()}>
      {(problem) => (
        <Button size="xs" variant="outline" onClick={() => addressing().refresh()}>
          {problem().retry}
        </Button>
      )}
    </Show>
  )
  return (
    <section
      aria-label="Address Agents"
      class="flex max-h-36 flex-col gap-1.5 overflow-y-auto px-1 pt-3"
    >
      <Show
        when={addressing().roster().length && addressing().canRunLead() !== false}
        fallback={
          <div class="flex flex-wrap items-center gap-2">
            <Text variant="caption" tone="muted" role="status">
              {!addressing().roster().length
                ? 'No Agents are enlisted in this conversation, so nothing can be addressed.'
                : addressing().offersOwnMachine()
                  ? CONNECT_OWN_MACHINE_COPY
                  : `${LEAD_RUN_NOT_PERMITTED_COPY} Your messages still reach everyone in the conversation.`}
            </Text>
            <Show when={addressing().roster().length && addressing().offersOwnMachine()}>
              <Button size="xs" variant="outline" onClick={openOwnMachines}>
                Connect
              </Button>
            </Show>
            {readAgain()}
          </div>
        }
      >
        <div class="flex flex-wrap items-center gap-2">
          <Text variant="label">Address</Text>
          <ToggleGroup
            multiple
            class="max-w-full min-w-0 flex-wrap"
            aria-label="Agents your next message addresses"
            value={[...addressing().recipients()]}
            onChange={(value: string[]) => addressing().setRecipients(value)}
          >
            <For each={addressing().roster()}>
              {(agent) => (
                <ToggleGroupItem
                  value={agent.agentId}
                  variant="outline"
                  size="sm"
                  class="max-w-full"
                  title={agent.label}
                  disabled={!addressing().canAsk(agent.agentId)}
                >
                  <span class="truncate">{agent.label}</span>
                </ToggleGroupItem>
              )}
            </For>
          </ToggleGroup>
          {readAgain()}
        </div>
        <Text variant="caption" tone="muted" role="status">
          {addressing().mode().label}.{' '}
          {addressing().mode().kind === 'none'
            ? 'Agents only answer when addressed. Pick them here or type @ and a name.'
            : 'Each addressed Agent answers once, as itself.'}
        </Text>
        <For each={addressing().ambiguousMentions()}>
          {(name) => (
            <Text variant="caption" role="status" data-group-ambiguous="">
              More than one Agent is called {name}, so none of them is asked yet. Pick the one you
              mean here or from the @ list.
            </Text>
          )}
        </For>
        <For
          each={addressing()
            .roster()
            .filter(({ agentId }) => addressing().silentReason(agentId))}
        >
          {(agent) => (
            <Text variant="caption" tone="muted" data-group-silent="">
              {agent.name ?? agent.label}: {addressing().silentReason(agent.agentId)}
            </Text>
          )}
        </For>
        <For
          each={addressing()
            .roster()
            .filter(({ agentId }) => !addressing().canAsk(agentId))}
        >
          {(agent) => (
            <Text variant="caption" tone="muted" data-group-not-askable="">
              {agent.name ?? agent.label}: {EXTERNAL_NOT_OWNER_COPY}
            </Text>
          )}
        </For>
      </Show>
    </section>
  )
}

function IntentRow(props: { addressing: GroupAddressing; intent: AddressingIntent }) {
  const agent = () => props.addressing.qualifyIntent(props.intent)
  return (
    <li class="flex flex-col gap-0.5" data-addressing-intent={props.intent.status}>
      <span class="flex flex-wrap items-center gap-2">
        <Text variant="label" class="max-w-full min-w-0">
          <span class="block truncate" title={agent().label}>
            {agent().label}
          </span>
        </Text>
        <StatusChip
          tone={props.intent.status === 'pending' ? 'pending' : 'warning'}
          label={props.intent.status === 'pending' ? 'Sending' : 'Not delivered'}
        />
        <Show when={props.intent.status === 'failed' && props.intent.failure?.retryable}>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void props.addressing.retry(props.intent.key)}
          >
            Retry
          </Button>
        </Show>
        <Show when={props.intent.status === 'failed'}>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => props.addressing.dismiss(props.intent.key)}
          >
            Dismiss
          </Button>
        </Show>
      </span>
      <Show when={props.intent.failure}>
        {(failure) => (
          <Text variant="caption" tone="muted" role="status">
            {failure().text}
          </Text>
        )}
      </Show>
    </li>
  )
}

function TurnRow(props: {
  addressing: GroupAddressing
  index: number
  of: number
  turn: ApiAddressedTurn
  requestStatus?: 'pending' | 'not_lead' | 'admitted' | 'unknown'
  retryAdmission?: () => void
}) {
  const view = () =>
    props.turn.state === 'claimed' && props.requestStatus === 'not_lead'
      ? {
          ...turnPresentation(props.turn),
          detail: `Nothing has started. ${
            props.addressing.silentReason(props.turn.agentId) ??
            'This Agent could not answer here when it was asked. Send a new message to ask again.'
          }`,
        }
      : turnPresentation(props.turn)
  const agent = () => props.addressing.qualify(props.turn)
  const avatar = () => props.addressing.agentAvatar(props.turn.agentId)
  const cancelState = () => props.addressing.cancelStates()[props.turn.id]
  const delivery = () =>
    props.addressing
      .intents()
      .find(
        (entry) =>
          entry.triggerMessageId === props.turn.triggerMessageId &&
          entry.agentId === props.turn.agentId &&
          entry.dispatchRevision === props.turn.dispatchRevision
      )
  const canCancel = () =>
    isLiveAddressedTurn(props.turn) &&
    props.addressing.currentUserId() === props.turn.addresserUserId
  // Only the addresser holds the intent (the server sends it to nobody else), and only a live turn
  // runs; a failed one keeps its controls, which say why and offer to try again.
  const ownLeadIntent = () =>
    props.turn.dispatched && (isLiveAddressedTurn(props.turn) || props.turn.state === 'failed')
      ? props.turn.leadTurnIntentId
      : null
  return (
    <li class="flex flex-col gap-0.5" data-addressed-turn={props.turn.state}>
      <span class="flex flex-wrap items-center gap-2">
        <Show when={props.of > 1}>
          <Text variant="micro" tone="muted" numeric>
            {props.index + 1} of {props.of}
          </Text>
        </Show>
        <Text variant="label" class="max-w-full min-w-0">
          <span class="block truncate" title={agent().label}>
            {agent().label}
          </span>
        </Text>
        <Show when={props.turn.state === 'claimed' && props.requestStatus === 'admitted'}>
          <StatusChip
            tone="info"
            label="Admitted"
            detail="Admission was confirmed; waiting for the turn to refresh."
          />
        </Show>
        <Show
          when={
            props.turn.state !== 'claimed' ||
            (props.requestStatus !== 'unknown' && props.requestStatus !== 'admitted')
          }
          fallback={
            <Show when={props.requestStatus === 'unknown'}>
              <StatusChip tone="warning" label="Admission status unavailable" />
            </Show>
          }
        >
          <Show
            when={props.turn.state === 'claimed' && props.requestStatus === 'pending'}
            fallback={<StatusChip tone={view().tone} label={view().label} detail={view().detail} />}
          >
            <StatusChip
              tone="pending"
              label="Pending admission"
              detail="The request is retained; it has not yet been admitted."
            />
            <Button
              size="xs"
              variant="outline"
              disabled={
                delivery()?.status === 'pending' ||
                (delivery()?.status === 'failed' && !delivery()?.failure?.retryable)
              }
              onClick={() => props.retryAdmission?.()}
            >
              Retry admission
            </Button>
          </Show>
        </Show>
        <Show when={props.turn.parentTurnId !== null}>
          <Text variant="micro" tone="muted">
            {turnOrigin(props.turn)}
          </Text>
        </Show>
        <Show when={canCancel() && cancelState()?.status !== 'done'}>
          <Button
            size="xs"
            variant="outline"
            aria-label={`Cancel turn for ${agent().label}`}
            aria-disabled={cancelState()?.status === 'pending' ? 'true' : undefined}
            onClick={() => {
              if (cancelState()?.status !== 'pending') void props.addressing.cancel(props.turn.id)
            }}
          >
            <Show when={cancelState()?.status === 'pending'}>
              <Spinner size="inline" label={false} />
            </Show>
            Cancel turn
          </Button>
        </Show>
      </span>
      <Show
        when={
          props.turn.state !== 'responded' &&
          props.turn.state !== 'dispatching' &&
          (props.turn.state !== 'claimed' ||
            (props.requestStatus !== 'pending' &&
              props.requestStatus !== 'admitted' &&
              props.requestStatus !== 'unknown'))
        }
      >
        <Text variant="caption" tone="muted">
          {view().detail}
        </Text>
      </Show>
      <Show when={cancelState()?.text}>
        {(text) => (
          <Text variant="caption" tone="muted" role="status">
            {text()}
          </Text>
        )}
      </Show>
      {/* Whoever asked sees the turn itself below; everyone sees that an answer is under way. */}
      <Show when={props.turn.state === 'dispatching' && !ownLeadIntent()}>
        <ExternalAgentWaitingRow
          name={agent().name ?? agent().label}
          avatar={avatar()}
          phase={props.turn.external?.delivery === 'queued' ? 'queued' : 'sent'}
          since={props.turn.createdAt}
        />
      </Show>
      <Show when={ownLeadIntent()} keyed>
        {(intentId) => (
          <GroupLeadTurnRun
            client={props.addressing.leadTurnHost.client}
            workspaceId={props.addressing.leadTurnHost.workspaceId}
            channelId={props.addressing.leadTurnHost.channelId()}
            audienceEpoch={props.addressing.audienceEpoch()}
            intentId={intentId}
            sent={props.addressing.askedHere(props.turn)}
            askedAt={props.turn.createdAt}
            agentLabel={agent().label}
            agentAvatar={avatar()}
            onTimelineChange={props.addressing.refresh}
          />
        )}
      </Show>
      <Show when={props.requestStatus === 'pending' && delivery()?.failure?.text}>
        {(text) => (
          <Text variant="caption" tone="muted" role="status">
            {text()}
          </Text>
        )}
      </Show>
    </li>
  )
}

type AddressRequestRead = Readonly<{
  loading: boolean
  error?: unknown
  value?: Readonly<{ epoch: number; value: ApiGroupAddressRequest | null }>
}>

/** The Agents a human message addressed, in the order the server committed them. */
export function MessageTurns(props: {
  addressing: GroupAddressing
  messageId: string
  hasRequest?: boolean
}) {
  // The message's address request, read beside the transcript rather than through a Loading
  // boundary: the rows say themselves that the status is loading or could not be read.
  // Loading from the start: a message with a request reads it as soon as it shows.
  const [request, setRequest] = createSignal<AddressRequestRead>({ loading: true })
  const [reads, setReads] = createSignal(0)
  const refetch = () => setReads((count) => count + 1)
  // The read that found no agent still pending. Nothing changes after that until the person asks to
  // read it again, so neither the turns being read again nor another message's request asks again for
  // each message shown: one that named an agent that cannot run used to be read on every tick.
  let settled: string | undefined
  createEffect(
    () => {
      const read = reads()
      return props.hasRequest && !props.addressing.unavailable()
        ? {
            messageId: props.messageId,
            epoch: props.addressing.audienceEpoch(),
            revision: props.addressing.requestRevision(),
            key: `${props.messageId}:${props.addressing.audienceEpoch()}:${read}`,
          }
        : undefined
    },
    (source) => {
      // Without a source the last read stays, as it did when the request stopped being read.
      if (!source || source.key === settled) return
      let current = true
      // The group's turns are re-read every few seconds: what is known stays shown meanwhile.
      setRequest((previous) => ({
        loading: previous.value?.epoch !== source.epoch,
        value: previous.value,
      }))
      props.addressing.readAddressRequest(source.messageId).then(
        (value) => {
          if (!current) return
          if (!value?.outcomes.some(({ status }) => status === 'pending')) settled = source.key
          setRequest({ loading: false, value: { epoch: source.epoch, value } })
        },
        (error: unknown) => {
          if (current) setRequest((previous) => ({ loading: false, error, value: previous.value }))
        }
      )
      return () => {
        current = false
      }
    }
  )
  const outcomes = () =>
    !request().loading &&
    !request().error &&
    request().value?.epoch === props.addressing.audienceEpoch()
      ? (request().value?.value?.outcomes ?? [])
      : []
  const requestStatus = (
    agentId: string
  ): 'pending' | 'not_lead' | 'admitted' | 'unknown' | undefined => {
    if (
      props.hasRequest &&
      (request().loading ||
        request().error ||
        !request().value ||
        request().value?.epoch !== props.addressing.audienceEpoch() ||
        !request().value?.value)
    )
      return 'unknown'
    const match = outcomes().find((entry) => entry.agentId === agentId)
    return match && match.status !== 'unavailable' ? match.status : undefined
  }
  const turns = createMemo(() =>
    props.addressing.turns().filter((turn) => turn.triggerMessageId === props.messageId)
  )
  // An intent whose turn the server has already retained is delivered; its own row would contradict
  // the turn row beside it (a lost response leaves the intent failed while the replay has the turn).
  const intents = createMemo(() =>
    props.addressing
      .intents()
      .filter(
        ({ agentId, dispatchRevision, triggerMessageId }) =>
          triggerMessageId === props.messageId &&
          !turns().some(
            (turn) => turn.agentId === agentId && turn.dispatchRevision === dispatchRevision
          )
      )
  )
  // Retry, Dismiss and Cancel turn go once they have worked, and would take the focus with them.
  const [list, setList] = createSignal<HTMLElement>()
  createEffect(list, (element) =>
    element ? keepFocus(element, () => element.querySelector('button')) : undefined
  )
  return (
    <Show
      when={
        !props.addressing.unavailable() &&
        (turns().length ||
          intents().length ||
          outcomes().some((entry) => entry.status === 'unavailable') ||
          (props.hasRequest && (request().loading || request().error)))
      }
    >
      <ul
        ref={setList}
        class="border-border mt-2 flex flex-col gap-2 border-s-2 ps-3"
        aria-label="Addressed Agents"
      >
        {/* By id: a re-read brings new objects, and a rebuilt row would drop its turn's controls. */}
        <For each={turns()} keyed={(turn) => turn.id}>
          {(turn, index) => (
            <TurnRow
              addressing={props.addressing}
              index={index()}
              of={turns().length}
              turn={turn()}
              requestStatus={requestStatus(turn().agentId)}
              retryAdmission={() =>
                void props.addressing
                  .retryAdmission(
                    props.messageId,
                    turn().agentId,
                    request().value?.value?.requestedPayer
                  )
                  .then(() => refetch())
              }
            />
          )}
        </For>
        <For each={intents()}>
          {(intent) => <IntentRow addressing={props.addressing} intent={intent} />}
        </For>
        <For each={outcomes().filter((entry) => entry.status === 'unavailable')}>
          {(entry) => (
            <li>
              <Text variant="caption" tone="muted">
                {props.addressing.roster().find(({ agentId }) => agentId === entry.agentId)
                  ?.label ?? `Agent ${shortId(entry.agentId)}`}{' '}
                could not be asked here, so it did not get this message.
              </Text>
            </li>
          )}
        </For>
        <Show when={props.hasRequest && request().loading}>
          <li>
            <Spinner size="inline" label="Loading addressing status" />
          </li>
        </Show>
        <Show when={props.hasRequest && request().error}>
          <li>
            <Text variant="caption" tone="muted">
              Addressing status could not be read.
            </Text>
            <Button size="xs" variant="outline" onClick={() => void refetch()}>
              Read again
            </Button>
          </li>
        </Show>
      </ul>
    </Show>
  )
}
