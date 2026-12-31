import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { ApiGroupSelection } from '@adea-ai/api-client'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import type {
  AgentSummary,
  ChannelSummary,
  ConversationParticipantRef,
  QualifiedAgentIdentity,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Avatar, AvatarFallback, initialsFrom } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox, CheckboxDescription, CheckboxLabel } from '@adea-ai/ui/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FieldError } from '@adea-ai/ui/components/ui/field'
import { InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Bot, EllipsisVertical, Lock, Search, X } from '@lucide/solid'
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { AgentAvatarMark, agentAvatarSrc } from './agent-avatars'
import {
  addPeopleDescription,
  agentCode,
  applyDraft,
  audienceChoices,
  audienceDirectory,
  canManageGroup,
  concurrentChangeNotice,
  conflictAfterUnclearSave,
  describeAgents,
  describeHumans,
  draftIsEmpty,
  emptyDraft,
  foreignAgentSummaries,
  GROUP_SHARE_WINDOW_MS,
  groupAudienceCopy,
  notOfferedNotes,
  outsideAgentNotice,
  groupGrantCopy,
  participantKey,
  participantLabelFrom,
  rebaseDraft,
  rosterChange,
  runGroupSave,
  standingByKey,
  standingDetail,
  toggleSelection,
  type AudienceAgent,
  type AudienceChoices,
  type AudienceSelection,
  type GroupFailure,
  type GroupStandingView,
  type RosterDraft,
  type AgentChoice,
} from './group-audience-model'
import { focusDropped } from './keep-focus'
import { keyedRows } from './keyed-rows'

/** What the server needs to replace a group's roster: who should be in it, and the version seen. */
export type GroupRosterSaveRequest = Readonly<{
  expectedVersion: number
  selection: ApiGroupSelection
}>

/**
 * Everything the manage surface knows about the tenant: the lists the server returned for this
 * workspace. There is no grant source here: the server issues grants from the selection it is sent.
 */
export type GroupAudienceContext = Readonly<{
  /** Home workspace of Agents the list does not include, learned from the group's own retained turns. */
  agentHomes?: ReadonlyMap<string, string>
  agents: readonly AgentSummary[]
  currentUserId: string | undefined
  members?: readonly WorkspaceMemberSummary[]
  workspaceId: string
  workspaces: readonly WorkspaceSummary[]
}>

/**
 * What a manager can do to one member's access besides adding and removing them (#1178). The host binds
 * these to the group routes. Each acts on a member, never on a grant: the server resolves the grant and
 * proves the caller's authority, so these only say who and what.
 */
export type GroupGrantActions = Readonly<{
  /** Foreign Agents from other workspaces the caller administers; never enlists by itself. */
  listForeignAgents?: () => Promise<
    readonly Readonly<{ agentId: string; name: string; workspaceId: string }>[]
  >
  /** Each member's standing: when they joined, when access ends, and whether it was revoked. */
  readStanding: () => Promise<readonly GroupStandingView[]>
  /** Revoke a member's access, or with a scope only their share of earlier messages. */
  revoke: (
    participant: ConversationParticipantRef,
    scope?: 'earlier_history'
  ) => Promise<Readonly<{ revoked: boolean }>>
  /** Share earlier messages with one current member for `expiresInMs`. */
  share: (participant: ConversationParticipantRef, expiresInMs: number) => Promise<unknown>
}>

type MemberRowView = Readonly<{
  agent?: AgentChoice
  /** The short id an Agent row shows beside its kind. */
  code?: string
  key: string
  kind: 'agent' | 'user'
  label: string
  problem?: string
  /** Role and access in a few words, e.g. "Member · access ends Dec 5". */
  sub: string
  tag?: 'adding' | 'new' | 'removing'
}>

const tagText = { adding: 'Adding', new: 'New', removing: 'Removing' } as const

/** A round initial for a person, a rounded square with a bot for an Agent. Decorative: the row names them. */
function MemberAvatar(props: {
  /** Set for an Agent that lives with a provider, which shows its picture instead of the bot. */
  agent?: Readonly<{ agentId?: string; external?: AgentSummary['external'] }>
  kind: 'agent' | 'user'
  label: string
  size?: 'xs' | 'md'
}) {
  const picture = () => {
    const { agentId, external } = props.agent ?? {}
    return agentId && external ? agentAvatarSrc({ id: agentId, external }) : undefined
  }
  return (
    <Avatar size={props.size ?? 'md'} aria-hidden="true">
      <Show
        when={props.kind === 'agent'}
        fallback={<AvatarFallback content={initialsFrom(props.label.split(' · ')[0] ?? '')} />}
      >
        <span class="bg-primary-subtle text-primary flex size-full items-center justify-center">
          <Show when={picture()} fallback={<Bot aria-hidden="true" class="size-3/5" />}>
            {(src) => <AgentAvatarMark src={src()} class="size-full" />}
          </Show>
        </span>
      </Show>
    </Avatar>
  )
}

/** The sub-line under a name: role or kind, then access; an Agent's short id rides at the end. */
function SubLine(props: { code?: string; text: string }) {
  return (
    <span class="text-muted-foreground truncate text-xs">
      {props.text}
      <Show when={props.code}>
        {(code) => (
          <>
            {' '}
            <code class="bg-muted rounded px-1 font-mono text-2xs">{code()}</code>
          </>
        )}
      </Show>
    </span>
  )
}

/**
 * The people and Agents that can be added: a search field holding the current picks as removable
 * tokens, and the matches grouped under People and Agents. Identity decides the row, never the name.
 */
function MemberPicker(props: {
  /** Everyone the tenant offers. Labels are told apart across all of them, members included. */
  choices: AudienceChoices
  /** Keys already in the group: labelled with the rest, but not offered. */
  present: ReadonlySet<string>
  disabled: boolean
  onToggle: (key: string) => void
  problems: Readonly<Record<string, string>>
  selected: AudienceSelection
}) {
  const [query, setQuery] = createSignal('')
  const humans = createMemo(() =>
    describeHumans(props.choices.humans).filter(({ choice }) => !props.present.has(choice.key))
  )
  const agents = createMemo(() =>
    describeAgents(props.choices.agents).filter(
      ({ choice }) => !choice.notOffered && !props.present.has(choice.key)
    )
  )
  const chosen = createMemo(() => new Set(props.selected))
  const foldedQuery = createMemo(() => foldSearchText(query().trim()))
  // Fold every choice once when the picker opens, then only the typed query per keystroke.
  const searchableHumans = createMemo(() =>
    humans().map((item) => ({ folded: foldSearchText(`${item.label} ${item.detail}`), item }))
  )
  const searchableAgents = createMemo(() =>
    agents().map((item) => ({
      folded: foldSearchText(`${item.label} ${item.detail} ${agentCode(item.choice.agentId)}`),
      item,
    }))
  )
  const shownHumans = createMemo(() => {
    const folded = foldedQuery()
    const entries = searchableHumans()
    return folded === ''
      ? humans()
      : entries.filter((entry) => entry.folded.includes(folded)).map((entry) => entry.item)
  })
  const shownAgents = createMemo(() => {
    const folded = foldedQuery()
    const entries = searchableAgents()
    return folded === ''
      ? agents()
      : entries.filter((entry) => entry.folded.includes(folded)).map((entry) => entry.item)
  })
  const notOffered = createMemo(() => notOfferedNotes(props.choices.agents, props.present))
  const tokens = createMemo(() =>
    [
      ...humans().map((item) => ({ ...item, kind: 'user' as const })),
      ...agents().map((item) => ({ ...item, kind: 'agent' as const })),
    ].filter(({ choice }) => chosen().has(choice.key))
  )
  const hasSameNames = createMemo(() => {
    const names = agents().map(({ choice }) => choice.name)
    return new Set(names).size !== names.length
  })
  // Keyed: every pick and each re-read of the group brings new objects, and a rebuilt row or token
  // would drop the focus on it.
  const humanRows = keyedRows(shownHumans, ({ choice }) => choice.key)
  const agentRows = keyedRows(shownAgents, ({ choice }) => choice.key)
  const tokenRows = keyedRows(tokens, ({ choice }) => choice.key)
  const [search, setSearch] = createSignal<HTMLInputElement>()
  const row = (
    kind: 'agent' | 'user',
    item: Accessor<
      Readonly<{
        choice: { agentId?: string; external?: AgentSummary['external']; key: string }
        detail: string
        label: string
      }>
    >
  ) => (
    <li
      class={cn('flex items-center gap-2.5 rounded-md px-2 py-1.5', {
        'bg-primary-subtle': chosen().has(item().choice.key),
      })}
      data-choice-key={item().choice.key}
      data-choice-selected={chosen().has(item().choice.key) ? '' : undefined}
    >
      <MemberAvatar agent={item().choice} kind={kind} label={item().label} />
      <div class="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
        <Checkbox
          class="items-center"
          checked={chosen().has(item().choice.key)}
          disabled={props.disabled}
          onChange={() => props.onToggle(item().choice.key)}
          aria-invalid={props.problems[item().choice.key] ? 'true' : undefined}
        >
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <CheckboxLabel class="min-w-0">
              <span class="block truncate leading-tight" title={item().label}>
                {item().label}
              </span>
            </CheckboxLabel>
            <CheckboxDescription>
              {item().detail}
              <Show when={kind === 'agent' && agentCode(item().choice.agentId!)}>
                {(code) => (
                  <>
                    {' '}
                    <code class="bg-muted rounded px-1 font-mono text-2xs">{code()}</code>
                  </>
                )}
              </Show>
            </CheckboxDescription>
          </div>
        </Checkbox>
        <Show when={props.problems[item().choice.key]}>
          {(problem) => <FieldError match>{problem()}</FieldError>}
        </Show>
      </div>
    </li>
  )
  return (
    <div
      class="border-input bg-card focus-within:border-ring min-w-0 overflow-hidden rounded-lg border"
      data-member-picker=""
    >
      <div class="border-border flex flex-wrap items-center gap-1.5 border-b px-2.5 py-2">
        <Search aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
        <For each={tokenRows()}>
          {({ item: token }) => (
            <span
              class="bg-primary-subtle inline-flex h-7 max-w-full items-center gap-1.5 rounded-full ps-1 text-xs font-medium"
              data-member-token={token().choice.key}
            >
              <MemberAvatar
                agent={token().kind === 'agent' ? (token().choice as AgentChoice) : undefined}
                kind={token().kind}
                label={token().label}
                size="xs"
              />
              <span class="truncate">{token().label}</span>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip={`Remove ${token().label} from your selection`}
                aria-label={`Remove ${token().label} from your selection`}
                disabled={props.disabled}
                onClick={() => {
                  props.onToggle(token().choice.key)
                  // The token leaves with its button.
                  search()?.focus()
                }}
              >
                <X aria-hidden="true" />
              </ActionButton>
            </span>
          )}
        </For>
        <InputGroupInput
          ref={setSearch}
          class="h-7 min-w-36"
          type="search"
          aria-label="Add people or agents"
          placeholder="Add people or agents…"
          disabled={props.disabled}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </div>
      <div class="flex max-h-64 flex-col overflow-y-auto p-1">
        <section class="flex flex-col" aria-label="People" data-audience-people="">
          <span class="px-2 pt-2 pb-1">
            <Text variant="overline" tone="muted">
              People
            </Text>
          </span>
          <Show
            when={shownHumans().length}
            fallback={
              <span class="px-2 pb-1">
                <Text variant="caption" tone="muted" role="status">
                  {humans().length ? 'Nobody matches.' : 'Nobody else in this workspace to add.'}
                </Text>
              </span>
            }
          >
            <ul class="flex flex-col">
              <For each={humanRows()}>{(entry) => row('user', entry.item)}</For>
            </ul>
          </Show>
        </section>
        <section class="flex flex-col" aria-label="Agents" data-audience-agents="">
          <span class="px-2 pt-2 pb-1">
            <Text variant="overline" tone="muted">
              Agents
            </Text>
          </span>
          <Show
            when={shownAgents().length}
            fallback={
              <span class="px-2 pb-1">
                <Text variant="caption" tone="muted" role="status">
                  {agents().length ? 'No Agent matches.' : 'No active Agents to add.'}
                </Text>
              </span>
            }
          >
            <ul class="flex flex-col">
              <For each={agentRows()}>{(entry) => row('agent', entry.item)}</For>
            </ul>
          </Show>
          <For each={notOffered()}>
            {(note) => (
              <span class="px-2 pb-1">
                <Text variant="caption" tone="muted" data-agent-not-offered="">
                  {note}
                </Text>
              </span>
            )}
          </For>
          <Show when={hasSameNames()}>
            <span class="px-2 pb-1">
              <Text variant="caption" tone="muted">
                {groupAudienceCopy.sameNameAgents}
              </Text>
            </span>
          </Show>
        </section>
      </div>
    </div>
  )
}

/** One footer line: a short note on the left, the dialog's actions on the right. */
function Footer(props: { children: JSX.Element; note: JSX.Element }) {
  return (
    <div class="border-border flex flex-wrap items-center justify-between gap-3 border-t pt-3">
      <div class="min-w-0 flex-1">{props.note}</div>
      <div class="flex shrink-0 gap-2">{props.children}</div>
    </div>
  )
}

/**
 * The manage dialog: the roster the server holds, the changes the person has drafted against it, and a
 * menu per member for their access. A change is saved against the version it was drafted on; if the
 * group moved under the draft the draft is kept and re-based, and the person reviews before saving.
 *
 * In `add` mode the same picker adds people or Agents to a direct conversation, which the save turns
 * into a group: its current members are shown and kept, and only additions can be drafted.
 */
export function GroupManageDialog(props: {
  audience: GroupAudienceContext
  channel: ChannelSummary
  /** Standing, revoke and share. Without it the dialog manages the roster only. */
  grants?: GroupGrantActions
  /** `add`: add to a direct conversation, turning it into a group. Defaults to managing a group. */
  mode?: 'add' | 'manage'
  onClose: () => void
  /** Called when the server reports a stale version, so the host re-reads the group. */
  onStale?: () => void
  onSave: (request: GroupRosterSaveRequest) => Promise<ChannelSummary>
  /** Called with what the server now holds after a save succeeds. */
  onSaved?: (channel: ChannelSummary) => void
  open: boolean
}) {
  const addMode = () => props.mode === 'add'
  const [draft, setDraft] = createSignal<RosterDraft>(emptyDraft)
  const [failure, setFailure] = createSignal<GroupFailure | null>(null)
  const [pending, setPending] = createSignal(false)
  const [body, setBody] = createSignal<HTMLDivElement>()
  // A native disabled button gives up focus, so the Save button that starts a send would drop focus
  // to the page and take Escape and Tab out of the dialog while the send is pending. Focus stays in
  // the dialog instead.
  createEffect(
    () => (pending() ? body() : undefined),
    (element) => {
      if (!element) return
      const active = document.activeElement
      if (!active || !element.contains(active) || active.matches(':disabled')) {
        element.focus({ preventScroll: true })
      }
    }
  )
  // The version and roster the member reviewed: snapshots, moved on only by a review or a context change.
  const [reviewed, setReviewed] = createSignal(untrack(() => props.channel.version))
  const [rosterAtReview, setRosterAtReview] = createSignal(
    untrack(() => props.channel.participants)
  )
  const [local, setLocal] = createSignal<string | null>(null)
  const [saved, setSaved] = createSignal(false)
  let inFlight = false
  // Bumped whenever the account, workspace or group changes, so an answer to a send that began before the
  // change is dropped even if the person has since come back to where it started.
  let generation = 0
  const [standing, setStanding] = createSignal<ReadonlyMap<string, GroupStandingView> | null>(null)
  const [standingFailed, setStandingFailed] = createSignal(false)
  const [foreign, setForeign] = createSignal<readonly AudienceAgent[]>([])
  const [grantBusy, setGrantBusy] = createSignal<string | null>(null)
  const [confirmRevoke, setConfirmRevoke] = createSignal<string | null>(null)
  const [grantNote, setGrantNote] = createSignal<Readonly<{ error: boolean; text: string }> | null>(
    null
  )
  // Fences grant reads and actions the same way `generation` fences roster saves.
  let grantGeneration = 0
  const choices = createMemo(() =>
    audienceChoices({
      agents: [...props.audience.agents, ...foreign()],
      currentUserId: props.audience.currentUserId,
      members: props.audience.members ?? [],
      workspaces: props.audience.workspaces,
    })
  )
  const directory = createMemo(() => audienceDirectory(choices()))
  const context = createMemo(
    () => `${props.audience.workspaceId}|${props.audience.currentUserId ?? ''}|${props.channel.id}`
  )
  const token = () => `${context()}#${generation}`
  // Closing or unmounting the dialog ends any send still waiting: its answer belongs to nobody on screen.
  const invalidate = () => {
    generation += 1
    grantGeneration += 1
    inFlight = false
  }
  onCleanup(invalidate)
  createEffect(
    () => props.open,
    (open) => {
      if (open) return
      invalidate()
      setPending(false)
    },
    { defer: true }
  )
  // Set when the last save's outcome was not known, so a conflict right after it is explained truthfully.
  let unclear = false
  const sameWorkspace = () => props.channel.workspaceId === props.audience.workspaceId
  const archived = () => props.channel.lifecycleState !== 'active'
  const canManage = () =>
    props.audience.members
      ? canManageGroup(props.audience.members, props.audience.currentUserId)
      : false
  const canChange = () => canManage() && !archived()
  const stale = () => props.channel.version !== reviewed()
  const unavailable = () => failure()?.kind === 'unavailable'
  // Once access is gone the group's title and roster are not shown any more, whatever was loaded before.
  const hidden = () => !sameWorkspace() || unavailable()

  createEffect(
    context,
    () => {
      generation += 1
      inFlight = false
      unclear = false
      setPending(false)
      setDraft(emptyDraft)
      setFailure(null)
      setLocal(null)
      setSaved(false)
      setReviewed(props.channel.version)
      setRosterAtReview(props.channel.participants)
      grantGeneration += 1
      setStanding(null)
      setStandingFailed(false)
      setForeign([])
      setGrantBusy(null)
      setConfirmRevoke(null)
      setGrantNote(null)
    },
    { defer: true }
  )

  const loadStanding = async () => {
    const grants = props.grants
    if (!grants || !sameWorkspace()) return
    const started = grantGeneration
    try {
      const members = await grants.readStanding()
      if (started !== grantGeneration) return
      setStanding(standingByKey(members))
      setStandingFailed(false)
    } catch {
      if (started !== grantGeneration) return
      setStanding(null)
      setStandingFailed(true)
    }
  }
  const loadForeign = async () => {
    const list = props.grants?.listForeignAgents
    if (!list || !canManage() || !sameWorkspace()) return
    const started = grantGeneration
    try {
      const candidates = await list()
      if (started !== grantGeneration) return
      setForeign(foreignAgentSummaries(candidates, props.audience.agents))
    } catch {
      // A failed candidate read offers no foreign Agents; it never reads as "there are none" elsewhere.
      if (started !== grantGeneration) return
      setForeign([])
    }
  }
  createEffect(
    () => [props.open, context(), props.channel.version] as const,
    ([open]) => {
      if (open) void loadStanding()
    }
  )
  createEffect(
    () => [props.open, context()] as const,
    ([open]) => {
      if (open) void loadForeign()
    }
  )

  const participantOf = (key: string) =>
    props.channel.participants.find((participant) => participantKey(participant) === key)
  const grantAction = async (
    key: string,
    action: (participant: ConversationParticipantRef) => Promise<string>
  ) => {
    const participant = participantOf(key)
    if (!participant || grantBusy() || !canChange()) return
    const started = grantGeneration
    setGrantBusy(key)
    setGrantNote(null)
    try {
      const text = await action(participant)
      if (started !== grantGeneration) return
      setGrantNote({ error: false, text })
    } catch {
      if (started !== grantGeneration) return
      setGrantNote({
        error: true,
        text: 'That change could not be made. The members were refreshed; check them and try again.',
      })
    } finally {
      if (started === grantGeneration) {
        setGrantBusy(null)
        setConfirmRevoke(null)
        void loadStanding()
        props.onStale?.()
      }
    }
  }
  const revokeAccess = (key: string, label: string) =>
    grantAction(key, async (participant) => {
      const result = await props.grants!.revoke(participant)
      return result.revoked ? `${label} no longer has access.` : `${label} already had no access.`
    })
  const shareEarlier = (key: string, label: string) =>
    grantAction(key, async (participant) => {
      await props.grants!.share(participant, GROUP_SHARE_WINDOW_MS)
      return `${label} can now read earlier messages.`
    })
  const stopSharing = (key: string, label: string) =>
    grantAction(key, async (participant) => {
      await props.grants!.revoke(participant, 'earlier_history')
      return `${label} can no longer read earlier messages.`
    })

  const review = () => {
    const next = rebaseDraft(draft(), props.channel.participants, choices())
    setDraft(next.draft)
    setReviewed(props.channel.version)
    setRosterAtReview(props.channel.participants)
    setFailure(null)
    setLocal(
      next.droppedAdds > 0
        ? `${next.droppedAdds} ${next.droppedAdds === 1 ? 'person or Agent' : 'people or Agents'} you chose to add ${next.droppedAdds === 1 ? 'is' : 'are'} no longer available and ${next.droppedAdds === 1 ? 'was' : 'were'} dropped from your changes.`
        : null
    )
  }
  const changes = createMemo(() =>
    rosterChange(rosterAtReview(), props.channel.participants, draft())
  )
  const labelOf = (key: string) => directory().labelByKey.get(key) ?? 'Someone'
  // What happens while the dialog is open is told in toasts, so the roster keeps its place. A group
  // that is gone fills the dialog in place instead, since nothing else is shown then.
  const whileOpen = (text: () => string | false | null | undefined) => () =>
    props.open && !hidden() && text()
  createNoticeToast(
    whileOpen(() => failure()?.text),
    { key: 'group-manage-failure' }
  )
  createNoticeToast(
    whileOpen(
      () =>
        stale() &&
        concurrentChangeNotice(changes().joined.map(labelOf), changes().left.map(labelOf))
    ),
    { key: 'group-manage-stale', tone: 'warning' }
  )
  createNoticeToast(whileOpen(local), { key: 'group-manage-local' })
  createNoticeToast(
    whileOpen(() => saved() && 'Saved. The members shown are what the server now holds.'),
    { key: 'group-manage-saved', tone: 'success' }
  )
  createNoticeToast(
    whileOpen(() => standingFailed() && groupGrantCopy.standingUnavailable),
    { key: 'group-manage-standing', tone: 'warning' }
  )
  createNoticeToast(
    whileOpen(() => grantNote()?.error && grantNote()?.text),
    { key: 'group-grant-note-error' }
  )
  createNoticeToast(
    whileOpen(() => grantNote()?.error === false && grantNote()?.text),
    { key: 'group-grant-note', tone: 'success' }
  )
  const roleOf = (userId: string) => {
    const role = directory().humanByUserId.get(userId)?.role
    return role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Member'
  }
  const workspaceOf = (agentId: string) => directory().agentByAgentId.get(agentId)?.workspaceLabel
  // Parsed and formatted once per standing map, not once per row on every draft or roster change.
  const standingDetails = createMemo(() => {
    const details = new Map<string, string | undefined>()
    for (const [key, view] of standing() ?? []) details.set(key, standingDetail(view))
    return details
  })

  const rows = createMemo<readonly MemberRowView[]>(() => {
    const directoryNow = directory()
    const details = standingDetails()
    const removing = new Set(draft().remove)
    const joined = new Set(stale() ? changes().joined : [])
    const current = props.channel.participants.map((participant): MemberRowView => {
      const key = participantKey(participant)
      const access = details.get(key)
      const kind = participant.kind === 'user' ? roleOf(participant.userId) : 'Agent'
      return {
        agent: directoryNow.agentByKey.get(key)?.choice,
        code: participant.kind === 'agent' ? agentCode(participant.agentId) : undefined,
        key,
        kind: participant.kind,
        label: participantLabelFrom(participant, directoryNow, props.audience.currentUserId),
        problem: failure()?.perParticipant[key],
        sub: [kind, access].filter(Boolean).join(' · '),
        tag: removing.has(key) ? 'removing' : joined.has(key) ? 'new' : undefined,
      }
    })
    const present = new Set(current.map(({ key }) => key))
    const adding = draft()
      .add.filter((key) => !present.has(key))
      .map((key): MemberRowView => {
        const human = directoryNow.humanByKey.get(key)?.choice
        const agent = directoryNow.agentByKey.get(key)?.choice
        return {
          agent,
          code: agent ? agentCode(agent.agentId) : undefined,
          key,
          kind: human ? 'user' : 'agent',
          label: directoryNow.labelByKey.get(key) ?? 'Someone',
          problem: failure()?.perParticipant[key],
          sub: human
            ? roleOf(human.userId)
            : ['Agent', agent ? workspaceOf(agent.agentId) : undefined].filter(Boolean).join(' · '),
          tag: 'adding',
        }
      })
    return [...current, ...adding]
  })

  // Keyed: each draft change and each re-read brings new objects, and a rebuilt row would drop the
  // focus its menu gives back. Field equality skips row updates whose content did not change.
  const sameMemberRow = (previous: MemberRowView, next: MemberRowView) =>
    previous.agent === next.agent &&
    previous.code === next.code &&
    previous.key === next.key &&
    previous.kind === next.kind &&
    previous.label === next.label &&
    previous.problem === next.problem &&
    previous.sub === next.sub &&
    previous.tag === next.tag
  const memberRows = keyedRows(rows, ({ key }) => key, sameMemberRow)
  // Revoking swaps the row's menu for its confirmation, and back once it is answered.
  createEffect(
    confirmRevoke,
    (key, previous) => {
      const row = body()?.querySelector(`[data-roster-key="${CSS.escape(key ?? previous ?? '')}"]`)
      const active = document.activeElement
      if (key || focusDropped() || active === body() || active?.contains(body() ?? null))
        row?.querySelector('button')?.focus()
    },
    { defer: true }
  )

  const present = createMemo(() => new Set(props.channel.participants.map(participantKey)))

  // Said to everyone who opens the dialog, also a coworker who can only read it.
  const outsideAgents = createMemo(() => {
    const here = new Set([...present(), ...draft().add])
    for (const key of draft().remove) here.delete(key)
    return choices().agents.filter(({ external, key }) => external && here.has(key))
  })

  const toggleRemove = (key: string) =>
    setDraft((value) => ({ ...value, remove: toggleSelection(value.remove, key) }))
  const toggleAdd = (key: string) =>
    setDraft((value) => ({ ...value, add: toggleSelection(value.add, key) }))

  const save = async () => {
    if (inFlight || draftIsEmpty(draft()) || stale() || !canChange()) return
    const participants = applyDraft(props.channel.participants, draft(), choices())
    setLocal(null)
    if (!participants.some((participant) => participant.kind === 'user')) {
      setLocal(
        `A group needs at least one person. ${participants.length === 0 ? 'Nobody' : 'Only Agents'} would be left.`
      )
      return
    }
    const humans = participants.flatMap((participant) =>
      participant.kind === 'user' ? [participant.userId] : []
    )
    const agents: QualifiedAgentIdentity[] = []
    const unknown: string[] = []
    for (const participant of participants) {
      if (participant.kind !== 'agent') continue
      const known = directory().agentByAgentId.get(participant.agentId)
      const workspaceId = known?.workspaceId ?? props.audience.agentHomes?.get(participant.agentId)
      if (workspaceId) agents.push({ agentId: participant.agentId, workspaceId })
      else unknown.push(participantLabelFrom(participant, directory()))
    }
    if (unknown.length) {
      setLocal(
        `The workspace of ${unknown.join(', ')} is not known here, so ${unknown.length === 1 ? 'it' : 'they'} cannot be identified exactly. Remove ${unknown.length === 1 ? 'it' : 'them'} from the group or save from a place that knows ${unknown.length === 1 ? 'its' : 'their'} workspace.`
      )
      return
    }
    inFlight = true
    const started = generation
    setPending(true)
    setFailure(null)
    setSaved(false)
    const expectedVersion = props.channel.version
    const outcome = await runGroupSave({
      context: token,
      operation: 'manage',
      send: () =>
        props.onSave({
          expectedVersion,
          selection: { agents, humans },
        }),
    })
    if (started !== generation) return
    inFlight = false
    setPending(false)
    if (outcome.status === 'ignored') return
    if (outcome.status === 'failed') {
      const next =
        unclear && outcome.failure.kind === 'conflict' ? conflictAfterUnclearSave : outcome.failure
      unclear = next.ambiguous
      if (next.kind === 'unavailable') {
        // Access is gone: nothing retained about the group stays on screen or in the draft.
        setDraft(emptyDraft)
        setRosterAtReview([])
        setLocal(null)
        setSaved(false)
      }
      setFailure(next)
      // A conflict, or a save that may or may not have landed, means the host should read the group again.
      if (next.kind === 'conflict' || next.ambiguous) props.onStale?.()
      return
    }
    unclear = false
    setDraft(emptyDraft)
    setReviewed(outcome.value.version)
    setRosterAtReview(outcome.value.participants)
    setSaved(true)
    props.onSaved?.(outcome.value)
  }

  const adds = createMemo(() => draft().add.filter((key) => !present().has(key)).length)
  const summary = () => {
    const removes = draft().remove.length
    if (adds() === 0 && removes === 0) return groupAudienceCopy.joinPointHistory
    return [adds() ? `${adds()} to add` : null, removes ? `${removes} to remove` : null]
      .filter(Boolean)
      .join(', ')
  }
  const saveLabel = () => {
    if (failure()?.retrySame || failure()?.ambiguous) return 'Try again'
    return draft().remove.length === 0 && adds() > 0 ? `Add ${adds()}` : 'Save'
  }
  const memberCount = () => props.channel.participants.length
  const headline = () =>
    `${memberCount()} ${memberCount() === 1 ? 'member' : 'members'}${archived() ? ' · Archived' : ''}`

  /** The options a manager has for one current member, in its own menu. */
  const memberMenu = (row: Accessor<MemberRowView>) => {
    const inForce = () => props.grants && standing()?.get(row().key)?.inForce === true
    return (
      <DropdownMenu placement="bottom-end">
        <DropdownMenuTrigger
          as={ActionButton}
          variant="ghost"
          size="icon-sm"
          tooltip={`Options for ${row().label}`}
          aria-label={`Options for ${row().label}`}
          disabled={pending() || grantBusy() !== null}
        >
          <EllipsisVertical aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow class="w-auto min-w-56">
          <Show when={inForce() && row().tag !== 'removing'}>
            <DropdownMenuItem onSelect={() => void shareEarlier(row().key, row().label)}>
              Share earlier messages
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void stopSharing(row().key, row().label)}>
              Stop sharing earlier messages
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setConfirmRevoke(row().key)}>
              Revoke access
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </Show>
          <DropdownMenuItem
            variant={row().tag === 'removing' ? undefined : 'destructive'}
            onSelect={() => toggleRemove(row().key)}
          >
            {row().tag === 'removing' ? 'Keep in group' : 'Remove from group'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  return (
    <ModalDialog
      modal={false}
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title={
        addMode() ? groupAudienceCopy.addTitle : hidden() ? 'Manage group' : props.channel.title
      }
      aria-label={
        addMode()
          ? hidden()
            ? groupAudienceCopy.addTitle
            : `${groupAudienceCopy.addTitle} to ${props.channel.title}`
          : hidden()
            ? 'Manage group'
            : `Manage ${props.channel.title}`
      }
      description={
        hidden() ? undefined : addMode() ? addPeopleDescription(props.channel) : headline()
      }
    >
      <Show
        when={!hidden()}
        fallback={
          <div class="grid gap-4" data-group-unavailable="">
            <EmptyState
              icon={<Lock aria-hidden="true" />}
              headingLevel={3}
              announceAs="alert"
              data-group-failure="unavailable"
              title="Not available"
              detail={
                sameWorkspace()
                  ? (failure()?.text ??
                    `You no longer have access to this ${addMode() ? 'conversation' : 'group'}.`)
                  : 'This group belongs to a different workspace, so nothing about it is shown.'
              }
            />
            <Footer note={null}>
              <Button variant="outline" onClick={() => props.onClose()}>
                Close
              </Button>
            </Footer>
          </div>
        }
      >
        <div
          ref={setBody}
          tabindex={-1}
          class="flex min-w-0 flex-col gap-3 outline-none"
          aria-busy={pending() ? 'true' : 'false'}
          data-group-manage={addMode() ? 'add' : 'manage'}
        >
          <Show when={canChange()}>
            <MemberPicker
              choices={choices()}
              present={present()}
              disabled={pending() || unavailable()}
              onToggle={toggleAdd}
              problems={failure()?.perParticipant ?? {}}
              selected={draft().add}
            />
          </Show>
          <section class="flex flex-col gap-1" aria-label="Members">
            <div class="flex min-h-6 items-center justify-between gap-2 px-1">
              <Text as="h3" variant="overline" tone="muted">
                Members
              </Text>
              <Show when={stale()}>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    review()
                    // The button leaves with the review.
                    body()?.focus({ preventScroll: true })
                  }}
                  data-group-stale=""
                >
                  Review updated roster
                </Button>
              </Show>
            </div>
            <ul class="flex flex-col" aria-label="Participants" data-group-roster="">
              <For each={memberRows()}>
                {({ item: row }) => (
                  <li
                    class={cn('flex items-center gap-3 rounded-md px-2 py-1.5', {
                      'bg-primary-subtle': row().tag === 'adding',
                    })}
                    data-roster-key={row().key}
                    data-roster-state={
                      row().tag === 'adding'
                        ? 'adding'
                        : row().tag === 'removing'
                          ? 'removing'
                          : 'current'
                    }
                  >
                    <MemberAvatar agent={row().agent} kind={row().kind} label={row().label} />
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span class="truncate text-sm font-medium">{row().label}</span>
                      <SubLine code={row().code} text={row().sub} />
                      <Show when={row().problem}>
                        <FieldError match data-roster-problem="">
                          {row().problem}
                        </FieldError>
                      </Show>
                    </span>
                    <Show when={row().tag}>
                      {(tag) => (
                        <Badge
                          variant={tag() === 'removing' ? 'outline' : 'subtle'}
                          class="shrink-0"
                          data-roster-tag={tag()}
                        >
                          {tagText[tag()]}
                        </Badge>
                      )}
                    </Show>
                    <Show
                      when={canChange() && row().tag !== 'adding' && !unavailable() && !addMode()}
                    >
                      <Show when={confirmRevoke() === row().key} fallback={memberMenu(row)}>
                        <span class="flex shrink-0 gap-1.5" data-roster-actions="">
                          <Button
                            size="xs"
                            variant="destructive"
                            disabled={grantBusy() !== null}
                            aria-label={`Revoke now: ${row().label}`}
                            onClick={() => void revokeAccess(row().key, row().label)}
                          >
                            <Show when={grantBusy() === row().key}>
                              <Spinner size="inline" label={false} />
                            </Show>
                            Revoke now
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={grantBusy() !== null}
                            onClick={() => setConfirmRevoke(null)}
                          >
                            Cancel
                          </Button>
                        </span>
                      </Show>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </section>
          <For each={outsideAgents()}>
            {(agent) => (
              <Text variant="caption" tone="muted" role="status" data-group-outside-agent="">
                {outsideAgentNotice(agent.name, agent.external?.sharedContext === true)}
              </Text>
            )}
          </For>
          <Show when={confirmRevoke()}>
            <Text variant="caption" tone="muted" role="status" data-group-revoke-notice="">
              {groupGrantCopy.revoke}
            </Text>
          </Show>
          <Show when={draft().remove.length > 0}>
            <Text variant="caption" tone="muted" data-group-removal-notice="">
              {groupAudienceCopy.removal}
            </Text>
          </Show>
          <Show
            when={canChange()}
            fallback={
              <Footer
                note={
                  <span
                    class="text-muted-foreground flex items-center gap-1.5 text-xs"
                    role="status"
                    data-group-readonly=""
                  >
                    <Show when={!archived()}>
                      <Lock aria-hidden="true" class="size-3.5 shrink-0" />
                    </Show>
                    {archived()
                      ? groupAudienceCopy.archived
                      : groupAudienceCopy.manageNeedsAuthority}
                  </span>
                }
              >
                <Button variant="outline" onClick={() => props.onClose()}>
                  Close
                </Button>
              </Footer>
            }
          >
            <Footer
              note={
                <span
                  class="text-muted-foreground block truncate text-xs"
                  role="status"
                  data-group-draft-summary=""
                >
                  {summary()}
                </span>
              }
            >
              {/* One button for both, so discarding the changes keeps the focus on it. */}
              <Button
                variant="ghost"
                disabled={pending()}
                onClick={() => {
                  if (draftIsEmpty(draft())) return props.onClose()
                  setDraft(emptyDraft)
                  setLocal(null)
                }}
              >
                {draftIsEmpty(draft()) ? 'Done' : 'Cancel'}
              </Button>
              <Button
                disabled={pending() || draftIsEmpty(draft()) || stale() || unavailable()}
                onClick={() => void save()}
              >
                <Show when={pending()}>
                  <Spinner size="inline" label={false} />
                </Show>
                {saveLabel()}
              </Button>
            </Footer>
          </Show>
        </div>
      </Show>
    </ModalDialog>
  )
}
