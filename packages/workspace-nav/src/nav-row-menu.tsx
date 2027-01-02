import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import {
  AppWindow,
  Archive,
  Check,
  CheckCheck,
  Code,
  Copy,
  Ellipsis,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitFork,
  Layers,
  Link,
  Mail,
  MailOpen,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RotateCw,
  Settings,
  Share2,
  SquareTerminal,
  Sun,
  Trash2,
  Ungroup,
  UserPlus,
  type LucideIcon,
  EyeOff,
} from '@lucide/solid'
import { flush, For, onSettled, Show, untrack, type Component } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

import type { NavMenuChoice, NavMenuItem, NavMenuItemId } from './adapters'
import { HostKindIcon } from './host-mark'
import { RowActionPlaceholder, type RowActions } from './row-actions'

type NavRowMenuProps = {
  /** The trigger's accessible name and tooltip, e.g. "Options for adea". */
  label: string
  items: readonly NavMenuItem[]
  /** `choice` is the value of the submenu entry picked, for an item with choices. */
  onSelect: (id: NavMenuItemId, choice?: string) => void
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
export const NAV_MENU_ICONS: Readonly<Record<NavMenuItemId, LucideIcon>> = {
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
  'mark-unread': Mail,
  'mark-read': MailOpen,
  'mark-all-read': CheckCheck,
  move: FolderInput,
  fork: GitFork,
  invite: UserPlus,
  'archive-sessions': Archive,
  remove: Trash2,
  hide: EyeOff,
  'add-folder': FolderPlus,
  'remove-folder': FolderMinus,
  'new-session-in': Plus,
  'restart-session': RotateCw,
  'open-in-new-window': AppWindow,
  sleep: Moon,
  wake: Sun,
  'add-to-group': Layers,
  'remove-from-group': Ungroup,
  'project-actions': Play,
  'task-folders': FolderTree,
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
      {(_mounted) => {
        // Taken once as the menu mounts: `takePress` is true only on its first call.
        const openOnMount = rowActions.takePress('menu')
        return <RowMenu {...props} openOnMount={openOnMount} />
      }}
    </Show>
  )
}

function RowMenu(props: NavRowMenuProps & { openOnMount: boolean }) {
  onSettled(() => {
    if (props.openOnMount && props.onOpenChange) props.onOpenChange(true)
  })
  return (
    <DropdownMenu
      open={props.open}
      onOpenChange={props.onOpenChange}
      // Only an uncontrolled menu that should open as it mounts names `defaultOpen`; ui-sdk
      // refuses a root given both `open` and `defaultOpen`. A default applies at mount only, so it
      // is read once (untracked) and never changes under the open menu.
      defaultOpen={untrack(() => !props.onOpenChange && props.openOnMount) || undefined}
      placement="bottom-end"
      gutter={4}
    >
      <DropdownMenuTrigger
        as={ActionButton}
        variant="ghost"
        size="icon-xs"
        tooltip={props.tooltips === false ? undefined : props.label}
        aria-label={props.label}
        data-row-action="menu"
        onKeyDown={(event) => {
          // A native button gains its click from Enter in a browser; honour the
          // same key press when it is delivered without that default action.
          if (event.key !== 'Enter' && event.key !== ' ') return
          if (event.currentTarget.getAttribute('aria-expanded') === 'true') return
          event.preventDefault()
          event.currentTarget.click()
        }}
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      {/* The menu opens in the top layer but stays inside the row in the DOM, so the tree would
          take a click or a key in it as the row's own. `data-tree-keyboard-stop` is the tree's
          marker for content that handles its own input: a menu item acts, the row does not. */}
      <DropdownMenuContent
        hideArrow
        portalMount={props.portalMount}
        data-tree-keyboard-stop=""
        class="max-h-(--available-height) overflow-x-hidden overflow-y-auto"
      >
        <NavMenuItems
          items={props.items}
          onSelect={props.onSelect}
          Item={DropdownMenuItem}
          Separator={DropdownMenuSeparator}
          Sub={DropdownMenuSub}
          SubTrigger={DropdownMenuSubTrigger}
          SubContent={DropdownMenuSubContent}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type MenuItemPart = Component<{
  variant?: 'default' | 'destructive'
  disabled?: boolean
  title?: string
  onSelect?: () => void
  onKeyDown?: (event: KeyboardEvent & { currentTarget: HTMLElement }) => void
  children?: JSX.Element
  'data-menu-item-id'?: string
  'data-menu-choice'?: string
}>

type SubmenuParts = Readonly<{
  Sub: Component<{ children?: JSX.Element }>
  SubTrigger: Component<{ children?: JSX.Element; 'data-menu-item-id'?: string }>
  SubContent: Component<{ children?: JSX.Element }>
}>

/** One submenu entry: the machine's mark, the folder's name and the machine's, checked when current. */
function ChoiceContent(props: { choice: NavMenuChoice }) {
  return (
    <>
      <Show when={props.choice.host}>
        {(host) => (
          <span
            class={
              host().off ? 'flex shrink-0 text-destructive' : 'flex shrink-0 text-muted-foreground'
            }
            title={host().label}
          >
            <HostKindIcon kind={host().kind} off={host().off} />
          </span>
        )}
      </Show>
      <span class="max-w-72 truncate">{props.choice.label}</span>
      <Show when={props.choice.detail}>
        <span class="max-w-48 truncate ps-2 text-muted-foreground">{props.choice.detail}</span>
      </Show>
      <Show when={props.choice.checked}>
        <Check class="ms-auto size-4 shrink-0" aria-hidden="true" data-menu-choice-checked="" />
        <span class="sr-only">(current)</span>
      </Show>
    </>
  )
}

/** A menu item acts on Enter and Space even when the press arrives without its default click. */
function pressOnKey(event: KeyboardEvent & { currentTarget: HTMLElement }) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  event.currentTarget.click()
}

/**
 * The adapter's menu items, each led by its icon: shared by a row's ⋯ menu and its right-click
 * menu so both read the same, laid out like the Files tree's row menu. An item with choices opens
 * them as a submenu; without the submenu parts its choices are listed in its place.
 */
export function NavMenuItems(
  props: {
    items: readonly NavMenuItem[]
    onSelect: (id: NavMenuItemId, choice?: string) => void
    Item: MenuItemPart
    Separator: Component
  } & Partial<SubmenuParts>
) {
  const select = (id: NavMenuItemId, choice?: string) => {
    props.onSelect(id, choice)
    // A menu action is done as its row closes; do not leave the
    // closing panel in front of the next press.
    flush()
  }
  const choiceItem = (item: NavMenuItem, choice: NavMenuChoice) => (
    <props.Item
      data-menu-item-id={item.id}
      data-menu-choice={choice.value}
      title={[choice.label, choice.detail].filter(Boolean).join(' · ')}
      onSelect={() => select(item.id, choice.value)}
      onKeyDown={pressOnKey}
    >
      <ChoiceContent choice={choice} />
    </props.Item>
  )
  return (
    <For each={props.items} keyed={(item) => item.id}>
      {(item) => (
        <>
          <Show when={item().separatorBefore}>
            <props.Separator />
          </Show>
          <Show
            when={item().choices?.length ? item().choices : undefined}
            fallback={
              <props.Item
                variant={item().destructive ? 'destructive' : 'default'}
                data-menu-item-id={item().id}
                disabled={item().disabled}
                title={item().tooltip}
                onSelect={() => select(item().id)}
                onKeyDown={pressOnKey}
              >
                <Dynamic component={NAV_MENU_ICONS[item().id]} aria-hidden="true" />
                {item().label}
                <Show when={item().hint}>
                  <span class="ms-auto ps-4 text-2xs text-muted-foreground">{item().hint}</span>
                </Show>
              </props.Item>
            }
          >
            {(choices) => {
              const { Sub, SubTrigger, SubContent } = props
              if (!Sub || !SubTrigger || !SubContent)
                return <For each={choices()}>{(choice) => choiceItem(item(), choice)}</For>
              return (
                <Sub>
                  <SubTrigger data-menu-item-id={item().id}>
                    <Dynamic component={NAV_MENU_ICONS[item().id]} aria-hidden="true" />
                    {item().label}
                  </SubTrigger>
                  <SubContent>
                    <MenuSearch
                      items={choices()}
                      text={(choice) => `${choice.label} ${choice.detail ?? ''}`}
                    >
                      {(shown) => (
                        <For each={shown()}>{(choice) => choiceItem(item(), choice)}</For>
                      )}
                    </MenuSearch>
                  </SubContent>
                </Sub>
              )
            }}
          </Show>
        </>
      )}
    </For>
  )
}
