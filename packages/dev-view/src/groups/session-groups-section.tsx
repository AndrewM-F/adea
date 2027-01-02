// The Dev sidebar's session groups (adea#397), above the projects: each group a collapsible row
// with its name, its most urgent session status and a menu, and under it the projects and sessions
// it holds, from any project and any machine this computer lists. They are the sidebar's own rows,
// with the same menus and folding, drawn here in place of the projects list. Leaving the group (or
// deleting it) puts them back there and never closes, archives or deletes anything. Loaded on
// first use.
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
} from '@lucide/solid'
import { For, Show, type Component } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { SessionGroup } from '@adea-ai/types/dev-runtime'
import type { NavProject } from '@adea-ai/workspace-nav/model'
import type { SessionGroupView } from './session-groups-model'

/** Rows as the projects list draws them: whole projects, or `flat` sessions naming their project. */
export type GroupRowsProps = Readonly<{
  label: string
  projects: readonly NavProject[]
  flat?: boolean
}>

export type SessionGroupsSectionProps = Readonly<{
  views: readonly SessionGroupView[]
  collapsedIds: ReadonlySet<string>
  Rows: Component<GroupRowsProps>
  onToggle(groupId: string): void
  onNewGroup(): void
  onRename(group: SessionGroup): void
  onTogglePin(group: SessionGroup): void
  onMove(group: SessionGroup, direction: -1 | 1): void
  onDelete(group: SessionGroup): void
  /** Tooltips on the icon buttons (off in the mobile sheet). */
  tooltips?: boolean
}>

const EMPTY_TEXT = {
  new: 'Empty. Add a project or session from its menu.',
  unavailable: 'Nothing in this group is available now.',
} as const

export function SessionGroupsSection(props: SessionGroupsSectionProps): JSX.Element {
  const tip = (text: string) => (props.tooltips === false ? undefined : text)
  return (
    <section class="flex flex-col gap-0.5 pb-1" aria-label="Groups" data-dev-session-groups="">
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
                  variant="ghost"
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
                <div class="ps-4">
                  <Show when={view().empty}>
                    {(empty) => (
                      <p class="ps-4 text-xs text-muted-foreground" data-dev-session-group-empty="">
                        {EMPTY_TEXT[empty()]}
                      </p>
                    )}
                  </Show>
                  <Show when={view().projects.length > 0}>
                    <props.Rows
                      label={`${view().group.name} projects`}
                      projects={view().projects}
                    />
                  </Show>
                  <Show when={view().sessions.length > 0}>
                    <props.Rows
                      label={`${view().group.name} sessions`}
                      projects={view().sessions}
                      flat
                    />
                  </Show>
                </div>
              </Show>
            </div>
          )
        }}
      </For>
    </section>
  )
}
