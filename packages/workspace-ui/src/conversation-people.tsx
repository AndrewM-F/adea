import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { agentAvatarSrc } from './agent-avatars'
import { createMemo, For, Show, type Accessor } from 'solid-js'
import { ConversationAvatar } from './conversation-avatar'
import type { KeyedRow } from './keyed-rows'
import { localProfile } from './local-profile'

export type ConversationPerson = Readonly<{
  active: boolean
  id: string
  label: string
  kind: 'agent' | 'user'
  avatarRef?: string
}>

/** The signed-in person's row id in a conversation's people. */
export const CURRENT_USER_ID = 'current-user'

/** Three or more people make a group worth drawing in full; a 1:1 shows only its Agent. */
export const AVATAR_GROUP_MIN = 3

/** Who is in a conversation: you, then its Agents (a project conversation with none, the project's). */
export function peopleForConversation(
  channel: ChannelSummary,
  agents: readonly AgentSummary[],
  directAgent?: AgentSummary
): ConversationPerson[] {
  const participantIds = new Set(
    channel.participants
      .filter(
        (participant): participant is { kind: 'agent'; agentId: string } =>
          participant.kind === 'agent'
      )
      .map(({ agentId }) => agentId)
  )
  if (directAgent) participantIds.add(directAgent.id)
  if (channel.kind === 'project' && participantIds.size === 0) {
    for (const agent of agents)
      if (agent.projectId === channel.projectId) participantIds.add(agent.id)
  }
  const activeAgentId = directAgent?.id ?? participantIds.values().next().value
  const people: ConversationPerson[] = [
    { active: false, id: CURRENT_USER_ID, kind: 'user', label: 'You' },
  ]
  for (const agent of agents) {
    if (!participantIds.has(agent.id)) continue
    people.push({
      active: activeAgentId === agent.id,
      id: agent.id,
      kind: 'agent',
      label: agent.name,
      ...(agentAvatarSrc(agent) ? { avatarRef: agentAvatarSrc(agent) } : {}),
    })
  }
  return people
}

/**
 * Who is in the conversation, drawn in the header's center. A 1:1 shows only the Agent: you are
 * always in your own conversation, so your avatar there says nothing. Three or more people are an
 * overlapping avatar group (shadcn AvatarGroup), you included, with your profile photo when set.
 */
export function ConversationPeople(props: {
  people: readonly KeyedRow<ConversationPerson, string>[]
}) {
  const shown = createMemo(() =>
    props.people.length >= AVATAR_GROUP_MIN
      ? props.people
      : props.people.filter(({ item }) => item().id !== CURRENT_USER_ID)
  )
  const grouped = () => shown().length >= AVATAR_GROUP_MIN
  return (
    <Show when={shown().length > 0}>
      <nav class="min-w-0" aria-label="People in this conversation">
        <ul
          class={cn('flex items-center justify-center', grouped() ? '-space-x-2' : 'gap-2')}
          data-avatar-group={grouped() ? '' : undefined}
        >
          <For each={shown()}>
            {({ item: person }) => <PersonAvatar person={person} grouped={grouped()} />}
          </For>
        </ul>
      </nav>
    </Show>
  )
}

function PersonAvatar(props: { person: Accessor<ConversationPerson>; grouped: boolean }) {
  const avatarRef = () =>
    props.person().id === CURRENT_USER_ID
      ? localProfile().photo || undefined
      : props.person().avatarRef
  return (
    <li
      class="relative grid shrink-0 place-items-center"
      aria-label={props.person().label}
      title={props.person().label}
    >
      <span
        class={cn('block rounded-full', {
          'ring-card ring-2': props.grouped && !props.person().active,
          'ring-primary ring-offset-card ring-2 ring-offset-1': props.person().active,
        })}
      >
        <ConversationAvatar kind={props.person().kind} avatarRef={avatarRef()} />
      </span>
      <Show when={props.person().active && !props.grouped}>
        <span class="border-card bg-primary absolute right-0 bottom-0 size-2.5 rounded-full border-2" />
      </Show>
    </li>
  )
}
