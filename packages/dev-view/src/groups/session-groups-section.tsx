// The Dev sidebar's session groups (adea#397), above the projects: each group a collapsible row
// with its name, its most urgent session status and a menu, and under it the projects it lists,
// each with the sessions it has now, then the sessions linked on their own, from any project and
// any machine this computer lists. A row opens its session or project where it lives; leaving the
// group (or deleting it) never closes, archives or deletes anything. Links this window cannot
// show are only counted, never named. Loaded on first use.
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
import {
  groupSummary,
  type GroupMemberRow,
  type GroupMemberView,
  type GroupProjectView,
  type SessionGroupView,
} from './session-groups-model'

export type SessionGroupsSectionProps = Readonly<{
  views: readonly SessionGroupView[]
  selectedLeafId: string | null | undefined
  selectedProjectRowId?: string | null | undefined
  /** Sessions show as tabs, not in the sidebar: a listed project opens instead of expanding. */
  projectsOnly?: boolean
  /** The collapsed groups, and the collapsed projects inside one (ids `onToggle` was given). */
  collapsedIds: ReadonlySet<string>
  /** A project row's own icon, as the projects list draws it. */
  projectIcon(rowId: string, open: boolean): JSX.Element
  onToggle(id: string): void
  onSelectMember(session: GroupMemberRow): void
  onSelectProject(project: GroupProjectView): void
  onNewGroup(): void
  onRename(group: SessionGroup): void
  onTogglePin(group: SessionGroup): void
  onMove(group: SessionGroup, direction: -1 | 1): void
  onDelete(group: SessionGroup): void
  onRemoveMember(group: SessionGroup, member: GroupMemberView): void
  onRemoveProject(group: SessionGroup, project: GroupProjectView): void
  /** Tooltips on the icon buttons (off in the mobile sheet). */
  tooltips?: boolean
}>

/** A session in a group: its status, its name and, on its own, the project it is from. */
function SessionButton(props: {
  session: GroupMemberRow
  selected: boolean
  showProject?: boolean
  onSelect(): void
}): JSX.Element {
  return (
    <Button
      type="button"
      variant={props.selected ? 'subtle' : 'ghost'}
      size="sm"
      class="min-w-0 flex-1 justify-start"
      aria-current={props.selected ? 'true' : undefined}
      data-dev-session-group-member={props.session.leafId}
      title={`${props.session.label} · ${props.session.projectName}`}
      onClick={() => props.onSelect()}
    >
      <LeafStatusIcon status={props.session.status} />
      <span class="min-w-0 flex-1 truncate text-start">{props.session.label}</span>
      <Show when={props.showProject}>
        <span class="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground">
          {props.session.projectName}
        </span>
      </Show>
    </Button>
  )
}

function RemoveButton(props: {
  group: string
  label: string
  tooltip: string | undefined
  onRemove(button: HTMLElement): void
}): JSX.Element {
  return (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-xs"
      tooltip={props.tooltip}
      aria-label={`Remove ${props.label} from ${props.group}`}
      data-dev-session-group-remove=""
      onClick={(event: MouseEvent) => props.onRemove(event.currentTarget as HTMLElement)}
    >
      <X aria-hidden="true" />
    </ActionButton>
  )
}

export function SessionGroupsSection(props: SessionGroupsSectionProps): JSX.Element {
  const tip = (text: string) => (props.tooltips === false ? undefined : text)
  // A removed row takes its own button away: the keyboard goes to the row now in its place, or to
  // the group once it is empty.
  let removed: { row: HTMLElement; list: HTMLElement; index: number } | undefined
  const noteRemoved = (button: HTMLElement) => {
    const row = button.closest('li')
    const list = row?.parentElement
    if (row && list) removed = { row, list, index: [...list.children].indexOf(row) }
  }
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
                <p class="ps-8 text-xs text-muted-foreground" data-dev-session-group-summary="">
                  {groupSummary(view())}
                </p>
                <ul class="flex flex-col">
                  <For each={view().projectRows} keyed={(project) => project.key}>
                    {(project) => {
                      const collapseKey = () => `${view().group.id}\u0000${project().key}`
                      // With sessions as tabs the sidebar lists projects only, here too.
                      const expandable = () => !props.projectsOnly && project().sessions.length > 0
                      const open = () => expandable() && !props.collapsedIds.has(collapseKey())
                      const selected = () =>
                        !expandable() && props.selectedProjectRowId === project().rowId
                      return (
                        <li class="flex flex-col">
                          <div class="flex items-center gap-0.5 ps-4">
                            <Button
                              type="button"
                              variant={selected() ? 'subtle' : 'ghost'}
                              size="sm"
                              class="min-w-0 flex-1 justify-start"
                              aria-expanded={expandable() ? (open() ? 'true' : 'false') : undefined}
                              aria-current={selected() ? 'true' : undefined}
                              data-dev-session-group-project={project().rowId}
                              title={project().label}
                              onClick={() =>
                                expandable()
                                  ? props.onToggle(collapseKey())
                                  : props.onSelectProject(project())
                              }
                            >
                              {props.projectIcon(project().rowId, open())}
                              <span class="min-w-0 flex-1 truncate text-start">
                                {project().label}
                              </span>
                              <Show when={!open() && project().status !== 'idle'}>
                                <LeafStatusIcon status={project().status} />
                              </Show>
                            </Button>
                            <RemoveButton
                              group={view().group.name}
                              label={project().label}
                              tooltip={tip('Remove from group')}
                              onRemove={(button) => {
                                noteRemoved(button)
                                props.onRemoveProject(view().group, project())
                              }}
                            />
                          </div>
                          <Show when={open()}>
                            <ul class="flex flex-col">
                              <For each={project().sessions} keyed={(session) => session.leafId}>
                                {(session) => (
                                  <li class="flex items-center ps-8">
                                    <SessionButton
                                      session={session()}
                                      selected={props.selectedLeafId === session().leafId}
                                      onSelect={() => props.onSelectMember(session())}
                                    />
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </li>
                      )
                    }}
                  </For>
                  <For each={view().members} keyed={(member) => member.key}>
                    {(member) => (
                      <li class="flex items-center gap-0.5 ps-4">
                        <SessionButton
                          session={member()}
                          selected={props.selectedLeafId === member().leafId}
                          showProject
                          onSelect={() => props.onSelectMember(member())}
                        />
                        <RemoveButton
                          group={view().group.name}
                          label={member().label}
                          tooltip={tip('Remove from group')}
                          onRemove={(button) => {
                            noteRemoved(button)
                            props.onRemoveMember(view().group, member())
                          }}
                        />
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
