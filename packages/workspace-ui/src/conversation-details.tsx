import type { AgentSummary, ChannelSummary, ProjectSummary } from '@adea-ai/types'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { DetailPanelField, DetailPanelSection } from '@adea-ai/ui/components/ui/detail-panel'
import { ItemGroup, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { MessageCopyAction } from '@adea-ai/ui/components/ui/message'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { createMemo, For, Show } from 'solid-js'

import { ConversationAvatar } from './conversation-avatar'
import { CURRENT_USER_ID, peopleForConversation } from './conversation-people'
import { machineNickname } from './machine-picker'
import { machineSelection } from './machine-selection'
import { deviceDateFormat } from './device-date-format'

const dateFormatter = deviceDateFormat('date-time', {
  dateStyle: 'medium',
  timeStyle: 'short',
})

const KIND_LABELS: Readonly<Record<ChannelSummary['kind'], string>> = {
  direct_agent: 'Direct',
  group: 'Group',
  project: 'Project',
}

/** "Oct 31, 2026, 12:00 PM", or nothing for a timestamp that does not parse. */
export function detailsTimestamp(value: string): string | undefined {
  const time = Date.parse(value)
  return Number.isFinite(time) ? dateFormatter().format(new Date(time)) : undefined
}

/**
 * The conversation's details: who is in it, where it runs, when it started and last changed, and
 * its id to copy. Read-only; every change happens in the conversation itself.
 */
export function ConversationDetailsDialog(props: {
  agents: readonly AgentSummary[]
  channel: ChannelSummary
  onClose: () => void
  projects: readonly ProjectSummary[]
  workspaceId: string
}) {
  const directAgent = () =>
    props.channel.kind === 'direct_agent'
      ? props.agents.find((agent) => agent.id === props.channel.agentId)
      : undefined
  const people = createMemo(() => peopleForConversation(props.channel, props.agents, directAgent()))
  const lead = () => people().find((person) => person.kind === 'agent' && person.active)
  const title = () => directAgent()?.name ?? props.channel.title
  const project = () =>
    props.channel.projectId
      ? props.projects.find((candidate) => candidate.id === props.channel.projectId)
      : undefined
  // Only Octy's conversations run on a chosen machine.
  const machine = () =>
    directAgent()?.isWorkspaceLead ? machineSelection(props.workspaceId)?.choice?.machine : null
  return (
    <ModalDialog
      open
      modal={false}
      size="fit"
      onClose={props.onClose}
      title={title()}
      headerLeading={
        <ConversationAvatar
          kind="agent"
          {...(lead()?.avatarRef ? { avatarRef: lead()!.avatarRef } : {})}
        />
      }
      aria-label="Conversation details"
    >
      <div class="flex flex-col gap-5" data-conversation-details="">
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{KIND_LABELS[props.channel.kind]}</Badge>
          <Badge variant="outline">
            {props.channel.visibility === 'workspace' ? 'Workspace' : 'Participants only'}
          </Badge>
          <Show when={props.channel.lifecycleState === 'archived'}>
            <Badge variant="outline">Archived</Badge>
          </Show>
        </div>

        <ItemGroup label="People">
          <For each={people()}>
            {(person) => (
              <ItemGroupEntry
                variant="muted"
                size="sm"
                media={
                  <ConversationAvatar
                    kind={person.kind}
                    {...(person.avatarRef ? { avatarRef: person.avatarRef } : {})}
                  />
                }
              >
                <ItemTitle>{person.id === CURRENT_USER_ID ? 'You' : person.label}</ItemTitle>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>

        <DetailPanelSection title="Details">
          <Show when={machine()}>
            {(current) => <DetailPanelField name="Machine" value={machineNickname(current())} />}
          </Show>
          <Show when={project()}>
            {(current) => <DetailPanelField name="Project" value={current().name} />}
          </Show>
          <DetailPanelField
            name="Task"
            value={props.channel.taskId ? 'Linked' : 'None'}
            muted={!props.channel.taskId}
          />
          <DetailPanelField name="Created" value={detailsTimestamp(props.channel.createdAt)} />
          <DetailPanelField name="Updated" value={detailsTimestamp(props.channel.updatedAt)} />
        </DetailPanelSection>

        <DetailPanelSection title="ID">
          <div class="flex min-w-0 items-center justify-between gap-2 text-sm">
            <dt class="visually-hidden">Conversation ID</dt>
            <dd class="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span class="text-muted-foreground min-w-0 truncate font-mono text-xs">
                {props.channel.id}
              </span>
              <MessageCopyAction text={() => props.channel.id} label="Copy conversation ID" />
            </dd>
          </div>
        </DetailPanelSection>
      </div>
    </ModalDialog>
  )
}
