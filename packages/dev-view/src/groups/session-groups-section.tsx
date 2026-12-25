// The Dev sidebar's session groups (adea#397), above the projects: each group a collapsible row
// with its name, its most urgent member status and a menu, and under it the sessions it links to,
// from any project and any machine this computer lists. A member row opens its session where it
// lives; leaving the group (or deleting it) never closes, archives or deletes a session. Members
// this window cannot show are only counted, never named. Loaded on first use.
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { LeafStatusIcon } from '@adea-ai/workspace-nav/nav-icons'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Layers,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
  X,
} from '@lucide/solid'
import { For, Show, createEffect } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { SessionGroup } from '@adea-ai/types/dev-runtime'
import { groupSummary, type GroupMemberView, type SessionGroupView } from './session-groups-model'

export type SessionGroupsSectionProps = Readonly<{
  views: readonly SessionGroupView[]
  selectedLeafId: string | null | undefined
  collapsedIds: ReadonlySet<string>
  onToggle(groupId: string): void
  onSelectMember(member: GroupMemberView): void
  onNewGroup(): void
  onRename(group: SessionGroup): void
  onTogglePin(group: SessionGroup): void
  onMove(group: SessionGroup, direction: -1 | 1): void
  onDelete(group: SessionGroup): void
  onRemoveMember(group: SessionGroup, member: GroupMemberView): void
  /** Tooltips on the icon buttons (off in the mobile sheet). */
  tooltips?: boolean
}>

export function SessionGroupsSection(props: SessionGroupsSectionProps): JSX.Element {
  const tip = (text: string) => (props.tooltips === false ? undefined : text)
  // A removed session takes its own button away: the keyboard goes to the session now in its
  // place, or to the group once it is empty.
  let removed: { row: HTMLElement; list: HTMLElement; index: number } | undefined
  createEffect(
    () => props.views,
    () => {
      if (!removed) return
      const { row, list, index } = removed
      focusWhenDrawn(() => {
        if (row.isConnected) return undefined
        const next = list.children[Math.min(index, list.children.length - 1)]
        return (
          next?.querySelector<HTMLElement>('[data-dev-session-group-remove]') ??
          list.parentElement?.querySelector<HTMLElement>('button')
        )
      })
      requestAnimationFrame(() => {
        if (!row.isConnected) removed = undefined
      })
    }
  )
  return (
    <section
      class="flex flex-col gap-0.5 pb-1"
      aria-label="Session groups"
      data-dev-session-groups=""
    >
      <div class="flex items-center justify-between gap-1 ps-2">
        <span class="text-xs font-medium text-muted-foreground">Groups</span>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-xs"
          tooltip={tip('New group')}
          aria-label="New group"
          data-dev-session-group-new=""
          onClick={() => props.onNewGroup()}
        >
          <Plus aria-hidden="true" />
        </ActionButton>
      </div>
      <For each={props.views} keyed={(view) => view.group.id}>
        {(view) => {
          const expanded = () => !props.collapsedIds.has(view().group.id)
          return (
            <div
              role="group"
              aria-label={view().group.name}
              data-dev-session-group={view().group.id}
            >
              <div class="flex items-center gap-0.5">
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  class="min-w-0 flex-1 justify-start"
                  aria-expanded={expanded() ? 'true' : 'false'}
                  title={view().group.objective}
                  onClick={() => props.onToggle(view().group.id)}
                >
                  <Show when={expanded()} fallback={<ChevronRight aria-hidden="true" />}>
                    <ChevronDown aria-hidden="true" />
                  </Show>
                  <Layers aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate text-start">{view().group.name}</span>
                  <Show when={view().group.pinned}>
                    <Pin aria-hidden="true" />
                    <span class="visually-hidden">Pinned</span>
                  </Show>
                  <Show when={view().status !== 'idle'}>
                    <LeafStatusIcon status={view().status} />
                  </Show>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    as={ActionButton}
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip={tip('Group options')}
                    aria-label={`${view().group.name} options`}
                  >
                    <Ellipsis aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={() => props.onRename(view().group)}>
                      <Pencil aria-hidden="true" />
                      Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => props.onTogglePin(view().group)}>
                      <Show when={view().group.pinned} fallback={<Pin aria-hidden="true" />}>
                        <PinOff aria-hidden="true" />
                      </Show>
                      {view().group.pinned ? 'Unpin' : 'Pin'}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => props.onMove(view().group, -1)}>
                      <ArrowUp aria-hidden="true" />
                      Move up
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => props.onMove(view().group, 1)}>
                      <ArrowDown aria-hidden="true" />
                      Move down
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => props.onDelete(view().group)}
                    >
                      <Trash2 aria-hidden="true" />
                      Delete group
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <Show when={expanded()}>
                <p class="ps-8 text-xs text-muted-foreground" data-dev-session-group-summary="">
                  {groupSummary(view())}
                </p>
                <ul class="flex flex-col">
                  <For each={view().members} keyed={(member) => member.key}>
                    {(member) => (
                      <li class="flex items-center gap-0.5 ps-4">
                        <Button
                          type="button"
                          variant="subtle"
                          size="sm"
                          class="min-w-0 flex-1 justify-start"
                          aria-current={
                            props.selectedLeafId === member().leafId ? 'true' : undefined
                          }
                          data-dev-session-group-member={member().leafId}
                          title={`${member().label} · ${member().projectName}`}
                          onClick={() => props.onSelectMember(member())}
                        >
                          <LeafStatusIcon status={member().status} />
                          <span class="min-w-0 flex-1 truncate text-start">{member().label}</span>
                          <span class="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground">
                            {member().projectName}
                          </span>
                        </Button>
                        <ActionButton
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          tooltip={tip('Remove from group')}
                          aria-label={`Remove ${member().label} from ${view().group.name}`}
                          data-dev-session-group-remove=""
                          onClick={(event: MouseEvent) => {
                            const row = (event.currentTarget as HTMLElement).closest('li')
                            const list = row?.parentElement
                            if (row && list)
                              removed = { row, list, index: [...list.children].indexOf(row) }
                            props.onRemoveMember(view().group, member())
                          }}
                        >
                          <X aria-hidden="true" />
                        </ActionButton>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          )
        }}
      </For>
    </section>
  )
}
