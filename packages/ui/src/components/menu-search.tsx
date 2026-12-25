// Search for a menu whose rows are a list of things (agents, projects, machines, folders), the way
// the shared Select and NativeSelect have it: past eight entries the open menu starts with a search
// field that holds focus, ignores case and accents, and empties when the menu closes. A shorter
// list draws no field. Place it first in a DropdownMenuContent or a submenu's content, or in a
// popover that lists buttons.
import { showsOptionSearch, matchesSearch } from '@adea-ai/ui/lib/text'
import { ComboboxField } from '@adea-ai/ui/components/ui/combobox'
import { type JSX } from '@solidjs/web'
import { Search } from '@lucide/solid'
import {
  createMemo,
  createSignal,
  createUniqueId,
  flush,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'

const ROWS = '[role^="menuitem"]:not([aria-disabled="true"])'

export function MenuSearch<T>(props: {
  /** Every entry, unfiltered: its length decides whether the menu has a field. */
  items: readonly T[]
  /** The text an entry is found by. */
  text: (item: T) => string
  /** Draws the entries that match, all of them until something is typed. */
  children: (shown: Accessor<readonly T[]>, searching: Accessor<boolean>) => JSX.Element
}) {
  const [query, setQuery] = createSignal('')
  const [active, setActive] = createSignal<string>()
  // Once shown the field stays: a live list that drops under the limit must not take focus away.
  const long = createMemo<boolean>(
    (shown) => shown === true || showsOptionSearch(props.items.length, undefined)
  )
  const searching = () => query().trim() !== ''
  const shown = createMemo(() =>
    searching()
      ? props.items.filter((item) => matchesSearch(props.text(item), query()))
      : props.items
  )
  const listId = createUniqueId()
  let field: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined
  let marked: Element | undefined

  const search = (value: string) => {
    const menu = field?.closest<HTMLElement>('[role="menu"]')
    // The menu keeps its width while its rows come and go.
    if (menu && !menu.style.minWidth) menu.style.minWidth = `${menu.offsetWidth}px`
    setQuery(value)
    setActive(undefined)
    flush()
    // The menu highlights the row that reports focus. Reporting it for the first match, without
    // moving focus, leaves the caret (and an input method) in the field.
    const first = menu && value.trim() !== '' && list?.querySelector(ROWS)
    if (!first) {
      // Back to nothing highlighted, as when the menu opened: the menu's own reset.
      menu?.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }))
      return
    }
    first.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    // A radio group draws its rows again as its list changes, and a row drawn again under the same
    // value is one the menu already counts as highlighted, so it goes unmarked.
    if (!first.hasAttribute('data-highlighted')) {
      first.setAttribute('data-highlighted', '')
      marked = first
    }
    first.scrollIntoView?.({ block: 'nearest' })
  }

  // Matches can shrink the menu from under a resting pointer; the match stays highlighted.
  const keepMatch = (event: PointerEvent) => {
    if (untrack(searching)) event.stopImmediatePropagation()
  }

  const bind = (input: HTMLInputElement) => {
    field = input
    input.addEventListener('keydown', (event) => {
      const editing = event.isComposing || input.value !== ''
      if (event.key === 'Escape' && input.value !== '' && !event.isComposing) {
        // The first Escape empties the field, the next one closes the menu.
        event.preventDefault()
        search('')
      } else if (
        !event.isComposing &&
        !(event.key.length === 1 && !event.ctrlKey && !event.metaKey) &&
        !(editing && /^(Home|End|ArrowLeft|ArrowRight)$/.test(event.key))
      )
        return
      // Text is the field's: the menu would jump to a row by letter or run one on Space.
      event.stopPropagation()
    })
  }

  return (
    <>
      <Show when={long()}>
        {(_long) => {
          onSettled(() => {
            const menu = field?.closest<HTMLElement>('[role="menu"]')
            if (!menu) return undefined
            // The menu moves focus to the row it highlights; the field takes it back, so typing
            // carries on after an arrow key or a pointer over the rows.
            const keepFocus = (event: FocusEvent) => {
              const target = event.target as HTMLElement
              if (target === field || target.closest('[role="menu"]') !== menu) return
              if (marked !== target) marked?.removeAttribute('data-highlighted')
              marked = undefined
              setActive(target === menu ? undefined : target.id)
              field?.focus({ preventScroll: true })
            }
            menu.addEventListener('focusin', keepFocus)
            menu.addEventListener('pointerleave', keepMatch, true)
            if (menu.contains(document.activeElement)) field?.focus({ preventScroll: true })
            return () => {
              menu.removeEventListener('focusin', keepFocus)
              menu.removeEventListener('pointerleave', keepMatch, true)
            }
          })
          return (
            <div
              data-slot="menu-search"
              class="sticky -top-1 z-10 -mx-1 -mt-1 mb-1 flex h-control-md shrink-0 items-center gap-2 border-b border-border bg-popover px-3"
            >
              <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <ComboboxField
                ref={bind}
                aria-label="Search"
                placeholder="Search"
                listId={listId}
                open
                activeId={active()}
                value={query()}
                onInput={(event) => search(event.currentTarget.value)}
              />
            </div>
          )
        }}
      </Show>
      <div ref={(element: HTMLDivElement) => (list = element)} id={listId} role="presentation">
        {untrack(() => props.children(shown, searching))}
      </div>
      <Show when={searching() && shown().length === 0}>
        <p
          data-slot="menu-search-empty"
          class="px-3 py-4 text-center text-sm text-muted-foreground"
        >
          No matches
        </p>
      </Show>
    </>
  )
}
