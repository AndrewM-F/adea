import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type {
  RoamModelChoice,
  RoamPresence,
  RoamSessionAgent,
  RoamSessionRow,
} from '@adea-ai/types/roam/sessions'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { DetailPanelField, DetailPanelSection } from '@adea-ai/ui/components/ui/detail-panel'
import { ItemGroup, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { MessageCopyAction } from '@adea-ai/ui/components/ui/message'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { createMemo, For, Show } from 'solid-js'

import { ConversationAvatar } from '../conversation-avatar'
import { detailsTimestamp } from '../conversation-details'
import { roleLabel } from './people-model'

function formatModel(model: RoamModelChoice | null | undefined): string | undefined {
  if (!model) return undefined
  const base = `${model.provider} / ${model.model}`
  return model.thinking && model.thinking !== 'off' ? `${base} (${model.thinking})` : base
}

function epochTimestamp(epochMs: number | undefined): string | undefined {
  if (epochMs === undefined || !Number.isFinite(epochMs) || epochMs <= 0) return undefined
  return detailsTimestamp(new Date(epochMs).toISOString())
}

/**
 * Details of an open Pi Roam conversation: participants, model, machine/folder, timestamps, and
 * session ID. Mirrors `ConversationDetailsDialog` for conventional conversations.
 */
export function RoamSessionDetailsDialog(props: {
  session: string
  title: string
  statusLabel: string
  role?: RoamSessionRow['role']
  madeAt?: number
  touchedAt?: number
  path?: readonly { id: string; name: string }[]
  agent?: RoamSessionAgent
  presence?: RoamPresence
  self?: string
  onClose: () => void
}) {
  const people = createMemo(() => {
    const entries: { id: string; label: string; kind: 'agent' | 'user'; avatarRef?: string }[] = [
      { id: 'self', label: 'You', kind: 'user' },
      { id: 'pi-roam', label: 'Pi Roam', kind: 'agent', avatarRef: OCTY_FACE_SRC },
    ]
    for (const person of props.presence?.first ?? []) {
      if (person.id === props.self) continue
      entries.push({ id: `person:${person.id}`, label: person.name, kind: 'user' })
    }
    for (const subagent of props.agent?.subagents ?? []) {
      entries.push({
        id: `subagent:${subagent.conversation}`,
        label: `${subagent.name} (subagent)`,
        kind: 'agent',
      })
    }
    return entries
  })

  const model = () => formatModel(props.agent?.model)
  const location = () => props.agent?.location ?? undefined
  const placePath = () => {
    const names = (props.path ?? []).map(({ name }) => name).filter(Boolean)
    return names.length > 0 ? names.join(' › ') : undefined
  }
  const created = () => epochTimestamp(props.madeAt)
  const updated = () => epochTimestamp(props.touchedAt)

  return (
    <ModalDialog
      open
      modal={false}
      size="fit"
      onClose={props.onClose}
      title={props.title || 'Pi Roam'}
      headerLeading={<ConversationAvatar kind="agent" avatarRef={OCTY_FACE_SRC} />}
      aria-label="Conversation details"
    >
      <div class="flex flex-col gap-5" data-conversation-details="">
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">Pi Roam</Badge>
          <Show when={props.role}>
            {(role) => <Badge variant="outline">{roleLabel(role())}</Badge>}
          </Show>
          <Badge variant="outline">{props.statusLabel}</Badge>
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
                <ItemTitle>{person.label}</ItemTitle>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>

        <DetailPanelSection title="Details">
          <Show when={model()}>{(value) => <DetailPanelField name="Model" value={value()} />}</Show>
          <Show when={location()?.machine}>
            {(value) => <DetailPanelField name="Machine" value={value()} />}
          </Show>
          <Show when={location()?.folder}>
            {(value) => <DetailPanelField name="Folder" value={value()} />}
          </Show>
          <Show when={placePath()}>
            {(value) => <DetailPanelField name="Location" value={value()} />}
          </Show>
          <Show when={created()}>
            {(value) => <DetailPanelField name="Created" value={value()} />}
          </Show>
          <Show when={updated()}>
            {(value) => <DetailPanelField name="Updated" value={value()} />}
          </Show>
        </DetailPanelSection>

        <DetailPanelSection title="ID">
          <div class="flex min-w-0 items-center justify-between gap-2 text-sm">
            <dt class="visually-hidden">Conversation ID</dt>
            <dd class="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span class="text-muted-foreground min-w-0 truncate font-mono text-xs">
                {props.session}
              </span>
              <MessageCopyAction text={() => props.session} label="Copy conversation ID" />
            </dd>
          </div>
        </DetailPanelSection>
      </div>
    </ModalDialog>
  )
}
