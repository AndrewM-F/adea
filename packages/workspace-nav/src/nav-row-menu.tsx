import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EllipsisVertical } from 'lucide-solid'
import { For, onMount, Show, untrack } from 'solid-js'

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

/** A row's ⋮ menu, rendered from the adapter's menu data. */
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
          <EllipsisVertical aria-hidden="true" />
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
        <EllipsisVertical aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        hideArrow
        placement="bottom-end"
        gutter={4}
        portalMount={props.portalMount}
        class="max-h-(--kb-popper-available-height) overflow-x-hidden overflow-y-auto"
      >
        <For each={props.items}>
          {(item) => (
            <>
              <Show when={item.separatorBefore}>
                <DropdownMenuSeparator />
              </Show>
              <DropdownMenuItem
                variant={item.destructive ? 'destructive' : 'default'}
                data-menu-item-id={item.id}
                disabled={item.disabled}
                onSelect={() => props.onSelect(item.id)}
              >
                {item.label}
                <Show when={item.hint}>
                  <span class="ms-auto ps-4 text-2xs text-muted-foreground">{item.hint}</span>
                </Show>
              </DropdownMenuItem>
            </>
          )}
        </For>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
