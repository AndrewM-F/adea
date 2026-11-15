import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Ellipsis } from 'lucide-solid'
import { For, Show } from 'solid-js'

import type { NavMenuItem, NavMenuItemId } from './adapters'

/** A row's ⋯ menu, rendered from the adapter's menu data. */
export function NavRowMenu(props: {
  /** The trigger's accessible name and tooltip, e.g. "Options for adea". */
  label: string
  items: readonly NavMenuItem[]
  onSelect: (id: NavMenuItemId) => void
  portalMount?: HTMLElement
  /** False inside a modal sheet, where a focus tooltip would swallow Escape. */
  tooltips?: boolean
  /**
   * Controlled open state: the row opens this same menu on right-click, so the pointer and the
   * keyboard reach one list of actions. Omit both to let the trigger own it.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  return (
    <DropdownMenu open={props.open} onOpenChange={props.onOpenChange}>
      <DropdownMenuTrigger
        as={ActionButton}
        variant="ghost"
        size="icon-xs"
        tooltip={props.tooltips === false ? undefined : props.label}
        aria-label={props.label}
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
