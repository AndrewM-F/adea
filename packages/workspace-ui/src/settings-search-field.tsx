// The search field at the top of the Settings sidebar. Typing ranks the settings table
// (`settings-search.ts`, the palette's scoring, keeping only the closest kind of match) and the results replace the
// section list in place; picking one hands it to the host, which opens the section and flashes the
// row (the palette's own pick). The framework owns the dialog and its navigation, so the field is mounted beside the
// navigation it finds on the page and the two share the sidebar column.
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Portal } from '@solidjs/web'
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'

import { focusAfterChange, focusSettingsSection } from './settings-focus'
import { highlightSetting } from './settings-highlight'
import {
  searchSettingsStrict,
  settingsSectionName,
  type SettingsSearchEntry,
} from './settings-search'

/** How many results the sidebar lists at once. */
const RESULT_LIMIT = 12

/** The next highlighted result after an arrow key, wrapping at either end. */
export function stepResult(current: number, step: 1 | -1, count: number): number {
  if (count === 0) return 0
  return (current + step + count) % count
}

/** Lays the sidebar out as one column: the field above the section list (or over it, searching). */
function placeField(root: HTMLElement, field: HTMLElement, searching: boolean) {
  const nav = root.querySelector<HTMLElement>(':scope > [data-slot="settings-navigation"]')
  const panels = root.querySelector<HTMLElement>(':scope > [data-slot="settings-layout-panels"]')
  if (!nav || !panels) return
  const rail = root.dataset.navigationLayout !== 'menus'
  root.style.setProperty('display', 'grid')
  root.style.setProperty('grid-template-columns', rail ? 'auto minmax(0, 1fr)' : 'minmax(0, 1fr)')
  root.style.setProperty(
    'grid-template-rows',
    rail ? 'auto minmax(0, 1fr)' : 'auto auto minmax(0, 1fr)'
  )
  // Sized by the section list's column, never widening it.
  field.style.setProperty('width', '0')
  field.style.setProperty('min-width', '100%')
  field.style.setProperty('min-height', '0')
  field.style.setProperty('grid-column', '1')
  field.style.setProperty('grid-row', searching && rail ? '1 / span 2' : '1')
  field.style.setProperty('z-index', '1')
  nav.style.setProperty('grid-column', '1')
  nav.style.setProperty('grid-row', '2')
  // Searching, the results stand where the sections were; the list keeps the column's width.
  nav.style.setProperty('visibility', searching ? 'hidden' : 'visible')
  panels.style.setProperty('grid-column', rail ? '2' : '1')
  panels.style.setProperty('grid-row', rail ? '1 / span 2' : '3')
}

/** The room the list keeps around a row it scrolls to: its own padding, for the focus ring. */
const REVEAL_MARGIN = 8

/**
 * How far to scroll so that `start` to `end` shows between `min` and `max`; the start wins. A row
 * that nearly fills the list gets only the room that is left, or its end would be cut off.
 */
const delta = (start: number, end: number, min: number, max: number) => {
  const room = Math.min(REVEAL_MARGIN, Math.max(0, (max - min - (end - start)) / 2))
  const first = min + room
  const last = max - room
  return start < first || end - start > last - first ? start - first : Math.max(0, end - last)
}

/** The open section's entry: its row in the list or, in a narrow window, its group's dropdown. */
const openEntry = (nav: HTMLElement) =>
  nav.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [aria-current]')

/** Scrolls the section list until the whole selected row shows. */
function revealSelected(nav: HTMLElement) {
  const selected = openEntry(nav)
  if (!selected) return
  const list = nav.getBoundingClientRect()
  const row = selected.getBoundingClientRect()
  nav.scrollTop += delta(row.top, row.bottom, list.top, list.bottom)
}

type OpenSection = Readonly<{ entry: HTMLElement; name: string | undefined }>

/**
 * Keeps the section list on the open page. The framework scrolls to the selected section before the
 * field takes its height off the list, and only just to the row's edge, so each new section scrolls
 * again. Later, a page opened by
 * a link or a button leaves focus on the old section (or on nothing, when the button went with its
 * page): it moves to the open one, and stays put anywhere else.
 */
function followSelected(nav: HTMLElement, previous: OpenSection | undefined) {
  const entry = openEntry(nav)
  if (!entry) return previous
  // A dropdown is the entry of every section in its group; the id on the open one's name tells
  // them apart.
  const name = entry.querySelector('[id]')?.id
  if (entry === previous?.entry && name === previous.name) return previous
  const selected = { entry, name }
  revealSelected(nav)
  if (!previous) return selected
  const focused = document.activeElement
  if (
    !focused ||
    focused === document.body ||
    focused === nav.closest('[role="dialog"]') ||
    // Only from the old section: an arrow key may already have moved focus on to the next one.
    (focused !== entry && focused === previous.entry)
  )
    entry.focus()
  return selected
}

export function SettingsSearchField(props: {
  /** Opens the entry's section; the row is flashed here once it is on the page. */
  onPick(entry: SettingsSearchEntry): void
  /** Called as the query changes, with whether it now has text. */
  onSearchingChange?(searching: boolean): void
}) {
  const [query, setQuery] = createSignal('')
  const [active, setActive] = createSignal(0)
  const listId = createUniqueId()
  const optionId = (index: number) => `${listId}-${index}`
  const results = createMemo(() => searchSettingsStrict(query(), RESULT_LIMIT))
  const update = (value: string) => {
    setQuery(value)
    setActive(0)
    props.onSearchingChange?.(value.trim().length > 0)
  }
  const pick = (entry: SettingsSearchEntry | undefined) => {
    if (!entry) return
    update('')
    props.onPick(entry)
    // The results go with the query, so focus goes to what was picked: its section's entry in the
    // list (shown again) and, for a row, on to the row's control once the section is on the page.
    focusAfterChange(() => {
      focusSettingsSection(entry.section)
      if (entry.flash) highlightSetting(entry.label, entry.section, { focus: true })
      return undefined
    })
  }
  return (
    <div class="flex h-full min-h-0 flex-col gap-1 bg-background px-2 pt-2 pb-1" role="search">
      <Input
        type="search"
        size="sm"
        aria-label="Search settings"
        placeholder="Search settings"
        autocomplete="off"
        spellcheck={false}
        value={query()}
        aria-controls={results().length > 0 ? listId : undefined}
        // Focus stays in the field; this names the result Enter would pick as the arrows move.
        aria-activedescendant={results().length > 0 ? optionId(active()) : undefined}
        onInput={(event) => update(event.currentTarget.value)}
        onKeyDown={(event) => {
          // While an input method composes, its keys choose or drop a candidate.
          if (event.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape' && query() !== '') {
            // Clears the field; a second Escape closes Settings as usual.
            event.preventDefault()
            event.stopPropagation()
            update('')
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (results().length === 0) return
            event.preventDefault()
            setActive((index) =>
              stepResult(index, event.key === 'ArrowDown' ? 1 : -1, results().length)
            )
          } else if (event.key === 'Enter') {
            event.preventDefault()
            pick(results()[active()])
          }
        }}
      />
      <Show when={query().trim() !== ''}>
        <div class="min-h-0 flex-1 overflow-y-auto pb-2" data-slot="settings-search-results">
          <Show
            when={results().length > 0}
            fallback={
              <p class="px-2 py-1.5 text-sm text-muted-foreground" role="status">
                No matches
              </p>
            }
          >
            <ul id={listId} aria-label="Matching settings">
              <For each={results()}>
                {(entry, index) => (
                  <li>
                    <ListRow
                      as="button"
                      id={optionId(index())}
                      dense
                      class="w-full text-start"
                      selected={index() === active()}
                      tooltip={settingsSectionName(entry.section)}
                      aria-description={settingsSectionName(entry.section)}
                      onPointerMove={() => setActive(index())}
                      onClick={() => pick(entry)}
                    >
                      {entry.title}
                    </ListRow>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
    </div>
  )
}

/**
 * Mounts `SettingsSearchField` at the top of the open Settings dialog's sidebar, and takes it
 * away (restoring the sidebar) when this unmounts. Render it while Settings is open.
 */
export function SettingsNavigationSearch(props: { onPick(entry: SettingsSearchEntry): void }) {
  const [host, setHost] = createSignal<HTMLElement>()
  const [searching, setSearching] = createSignal(false)
  let root: HTMLElement | undefined
  let field: HTMLDivElement | undefined
  let selected: OpenSection | undefined
  // The rows widen when the app's font arrives or the text size changes, which moves the selected
  // one out of view after it was scrolled to.
  let list: HTMLElement | undefined
  const rows =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(() => list && revealSelected(list))
  const place = () => {
    if (root && field) placeField(root, field, searching())
  }
  const attach = () => {
    const nav = document.querySelector<HTMLElement>(
      '[role="dialog"] [data-slot="settings-navigation"]'
    )
    const parent = nav?.parentElement
    if (!nav || !parent) return
    if (parent !== root || field?.parentElement !== parent) {
      root = parent
      field ??= document.createElement('div')
      field.dataset.slot = 'settings-search'
      parent.prepend(field)
      setHost(field)
      selected = undefined
    }
    place()
    // The list and the dropdowns replace each other as the window's width changes; that is not a
    // new section, so focus stays put.
    if (nav !== list) selected = undefined
    selected = followSelected(nav, selected)
    if (nav !== list) {
      list = nav
      rows?.disconnect()
      for (const group of nav.children) rows?.observe(group)
    }
  }
  onSettled(() => {
    // The dialog's content loads on demand and its layout follows the window width. The page makes
    // many DOM batches while Settings is open, so placement runs once per frame, not once per batch.
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        attach()
      })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-navigation-layout'],
    })
    attach()
    return () => {
      observer.disconnect()
      rows?.disconnect()
      if (frame) cancelAnimationFrame(frame)
      field?.remove()
      if (root) {
        for (const element of [root, ...root.children] as HTMLElement[])
          for (const property of [
            'display',
            'grid-template-columns',
            'grid-template-rows',
            'grid-column',
            'grid-row',
            'visibility',
          ])
            element.style.removeProperty(property)
      }
    }
  })
  return (
    <Show when={host()}>
      {(mount) => (
        <Portal mount={mount()}>
          <SettingsSearchField
            onPick={props.onPick}
            onSearchingChange={(next) => {
              setSearching(next)
              place()
            }}
          />
        </Portal>
      )}
    </Show>
  )
}
