import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import {
  Archive,
  CheckCheck,
  Code,
  Copy,
  Dot,
  Ellipsis,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Link,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  Settings,
  Share2,
  SquareTerminal,
  Trash2,
} from 'lucide-solid'
import { For, onMount, Show, untrack, type Component, type JSX } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import type { NavMenuItem, NavMenuItemId } from './adapters'
import { RowActionPlaceholder, type RowActions } from './row-actions'

type NavRowMenuProps = {
  /** The trigger's accessible name and tooltip, e.g. "Options for adea". */
  label: string
  items: readonly NavMenuItem[]
  onSelect: (id: NavMenuItemId) => void
  portalMount?: HTMLElement
  /** False inside a modal sheet, where a focus tooltip would swallow Escape. */
  tooltips?: boolean
  /**
   * The row's deferred actions: until the row is used the menu is a look-alike
   * placeholder, and it mounts (open, when the placeholder was pressed) after.
   */
  rowActions?: RowActions
  /** Controlled state used to open the same menu from a row's context menu. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

/** Every menu item leads with an icon, laid out like the Files tree's row menu. */
export const NAV_MENU_ICONS: Readonly<
  Record<NavMenuItemId, Component<{ 'aria-hidden'?: 'true' }>>
> = {
  rename: Pencil,
  settings: Settings,
  share: Share2,
  archive: Archive,
  delete: Trash2,
  'copy-link': Link,
  'copy-path': Copy,
  'open-in-finder': FolderOpen,
  'open-in-editor': Code,
  'open-in-terminal': SquareTerminal,
  'switch-branch': GitBranch,
  'add-repository': FolderPlus,
  pin: Pin,
  unpin: PinOff,
  'mark-unread': Dot,
  'mark-read': MailOpen,
  'mark-all-read': CheckCheck,
  move: FolderInput,
  fork: GitFork,
  'archive-sessions': Archive,
  remove: Trash2,
}

/** A row's ⋯ menu, rendered from the adapter's menu data. */
export function NavRowMenu(props: NavRowMenuProps) {
  const rowActions = untrack(() => props.rowActions)
  if (!rowActions) return <RowMenu {...props} openOnMount={false} />
  return (
    <Show
      when={rowActions.mounted()}
      fallback={
        <RowActionPlaceholder
          actions={rowActions}
          action="menu"
          menu
          tooltip={props.tooltips !== false}
          aria-label={props.label}
        >
          <Ellipsis aria-hidden="true" />
        </RowActionPlaceholder>
      }
    >
      <RowMenu {...props} openOnMount={rowActions.takePress('menu')} />
    </Show>
  )
}

function RowMenu(props: NavRowMenuProps & { openOnMount: boolean }) {
  onMount(() => {
    if (props.openOnMount && props.onOpenChange) props.onOpenChange(true)
  })
  return (
    <DropdownMenu
      open={props.open}
      onOpenChange={props.onOpenChange}
      defaultOpen={untrack(() => !props.onOpenChange && props.openOnMount)}
    >
      <DropdownMenuTrigger
        as={ActionButton}
        variant="ghost"
        size="icon-xs"
        tooltip={props.tooltips === false ? undefined : props.label}
        aria-label={props.label}
        data-row-action="menu"
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        hideArrow
        placement="bottom-end"
        gutter={4}
        portalMount={props.portalMount}
        class="max-h-(--kb-popper-available-height) overflow-x-hidden overflow-y-auto"
      >
        <NavMenuItems
          items={props.items}
          onSelect={props.onSelect}
          Item={DropdownMenuItem}
          Separator={DropdownMenuSeparator}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type MenuItemPart = Component<{
  variant?: 'default' | 'destructive'
  disabled?: boolean
  onSelect?: () => void
  children?: JSX.Element
  'data-menu-item-id'?: string
}>

/**
 * The adapter's menu items, each led by its icon: shared by a row's ⋯ menu and its right-click
 * menu so both read the same, laid out like the Files tree's row menu.
 */
export function NavMenuItems(props: {
  items: readonly NavMenuItem[]
  onSelect: (id: NavMenuItemId) => void
  Item: MenuItemPart
  Separator: Component
}) {
  return (
    <For each={props.items}>
      {(item) => (
        <>
          <Show when={item.separatorBefore}>
            <props.Separator />
          </Show>
          <props.Item
            variant={item.destructive ? 'destructive' : 'default'}
            data-menu-item-id={item.id}
            disabled={item.disabled}
            onSelect={() => props.onSelect(item.id)}
          >
            <Dynamic component={NAV_MENU_ICONS[item.id]} aria-hidden="true" />
            {item.label}
            <Show when={item.hint}>
              <span class="ms-auto ps-4 text-2xs text-muted-foreground">{item.hint}</span>
            </Show>
          </props.Item>
        </>
      )}
    </For>
  )
}
