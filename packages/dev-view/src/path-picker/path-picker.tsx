/*
 * PathPicker: the one field the app uses for a folder or file on this device. A text field with
 * the Add project palette's folder typeahead (type `/` or `~/` and the folders in that directory
 * list under it, filtered as you type) and a Browse button that opens the host's native picker.
 * The field is a ComboboxField (a free-text combobox, so screen readers hear the list open and
 * close) over a Listbox. The field keeps focus and drives its highlight; the list takes focus too
 * (a press, or Tab without a Browse button), with its own arrow keys.
 *
 * Keys follow the palette: ↑↓ move, Enter picks the highlighted folder (or the typed path), Tab
 * (or →) opens the highlighted folder or completes the typed name, Esc closes the list.
 *
 * `dev.project.browse` lists folders only, so in `file` mode the typeahead walks to the file's
 * folder and the native picker (or the typed name) names the file.
 */
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ComboboxField } from '@adea-ai/ui/components/ui/combobox'
import { InputGroup, InputGroupAddon } from '@adea-ai/ui/components/ui/input-group'
import { Listbox, ListboxItem } from '@adea-ai/ui/components/ui/listbox'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ChevronRight, CornerLeftUp, FolderOpen } from '@lucide/solid'
import { FileTypeIcon } from '../file-icons/file-icon'
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  untrack,
} from 'solid-js'

import { resolvePastedPath, type FilesystemBrowseEntry } from '../sidebar/t3-browse-path'
import { createPathBrowser, type PathBrowse } from './path-browser'

export type PathPickerMode = 'folder' | 'file'

export type PathPickerProps = Readonly<{
  value: string
  onValueChange(value: string): void
  /**
   * A path was chosen: Enter, a picked row, or the native picker. Folder rows and a typed path
   * that names a listed folder arrive absolute. With it, Enter never submits a surrounding form.
   */
  onCommit?: (path: string) => void
  /** Focus left the field and its list. */
  onBlur?: () => void
  /** `folder` (the default) picks a folder; `file` picks a file inside one. */
  mode?: PathPickerMode
  /** Lists folders (`dev.project.browse`); without it the field takes a typed path only. */
  browse?: PathBrowse
  /** The host's native picker; without it there is no Browse button. */
  pick?: () => Promise<string | null | undefined>
  id?: string
  name?: string
  placeholder?: string
  'aria-label'?: string
  'aria-invalid'?: 'true' | 'false'
  'aria-describedby'?: string
  disabled?: boolean
  readonly?: boolean
  required?: boolean
  size?: 'sm' | 'md'
  /** The list takes room under the field instead of floating over what follows: for a field at
   *  the end of a dialog, whose edge would cut a floating list off. */
  inlineList?: boolean
  class?: string
  /** The Browse button's name; "Browse for a folder" or "Browse for a file" by default. */
  browseLabel?: string
}>

/** The folders under the typed directory: ".." first, then the matches. */
type Row = Readonly<{ kind: 'up' }> | Readonly<{ kind: 'entry'; entry: FilesystemBrowseEntry }>

const UP_VALUE = 'path:up'
const rowValue = (row: Row) => (row.kind === 'up' ? UP_VALUE : `path:${row.entry.fullPath}`)

/** Keys the field handles stay with it: the list under it never acts on them too. */
const handled = (event: KeyboardEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

export function PathPicker(props: PathPickerProps) {
  const listId = `path-picker-${createUniqueId()}`
  const optionId = (index: number) => `${listId}-${index}`
  const [focused, setFocused] = createSignal(false)
  const [dismissed, setDismissed] = createSignal(false)
  /** The highlighted row's index; -1 until the arrows choose one, so Enter names the typed path. */
  const [highlighted, setHighlighted] = createSignal(-1)
  const [picking, setPicking] = createSignal(false)
  let input: HTMLInputElement | undefined
  let root: HTMLDivElement | undefined
  let list: HTMLDivElement | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const mode = () => props.mode ?? 'folder'
  const browser = createPathBrowser({
    query: () => props.value,
    browse: () => props.browse,
    enabled: () => focused() && !props.disabled && !props.readonly,
  })

  const rows = createMemo<readonly Row[]>(() => {
    if (!browser.isBrowsing()) return []
    const entries = browser.matches().visibleEntries.map((entry): Row => ({ kind: 'entry', entry }))
    return browser.path().canBrowseUp ? [{ kind: 'up' }, ...entries] : entries
  })
  const listing = () => browser.listing()
  const open = () =>
    focused() &&
    !dismissed() &&
    browser.isBrowsing() &&
    (rows().length > 0 || listing()?.status !== 'ready')
  const active = (): Row | undefined => (open() ? rows()[highlighted()] : undefined)
  // The list hangs under the field, so in a dialog that scrolls it can open below the fold: bring
  // it into view when it opens and when its rows arrive.
  createEffect(
    () => (open() ? rows().length : undefined),
    (count) => {
      if (count === undefined) return
      const frame = requestAnimationFrame(() => list?.scrollIntoView?.({ block: 'nearest' }))
      return () => cancelAnimationFrame(frame)
    }
  )

  /** Set the text from code, keep the caret at its end and the list showing. */
  const replace = (next: string) => {
    setHighlighted(-1)
    setDismissed(false)
    props.onValueChange(next)
    queueMicrotask(() => {
      if (!input || disposed) return
      input.focus()
      input.setSelectionRange(next.length, next.length)
    })
  }
  const commit = (path: string) => {
    setHighlighted(-1)
    setDismissed(true)
    props.onValueChange(path)
    props.onCommit?.(path)
  }

  /** A row ran: ".." goes up; a folder is the pick in folder mode and a step in file mode. */
  const run = (row: Row) => {
    if (row.kind === 'up') {
      const parent = browser.up()
      if (parent !== undefined) replace(parent)
      return
    }
    if (mode() === 'folder') commit(row.entry.fullPath)
    else replace(browser.into(row.entry.name))
  }
  const openRow = (row: Row) => {
    if (row.kind === 'up') return run(row)
    replace(browser.into(row.entry.name))
  }

  /** Enter on the typed path: the folder it names when listed, else the text as typed. */
  const commitTyped = () => {
    const typed = props.value.trim()
    if (typed === '') return
    commit(mode() === 'folder' ? (browser.resolved() ?? typed) : typed)
  }

  const browseNative = async () => {
    if (!props.pick || picking()) return
    setPicking(true)
    let picked: string | null | undefined
    try {
      picked = await props.pick()
    } catch {
      picked = undefined
    }
    if (disposed) return
    setPicking(false)
    if (picked) commit(picked)
  }

  const move = (step: 1 | -1) => {
    const count = rows().length
    if (count === 0) return
    setDismissed(false)
    const current = highlighted()
    const next = current < 0 ? (step === 1 ? 0 : count - 1) : (current + step + count) % count
    setHighlighted(next)
    // Focus stays in the field, so nothing else scrolls the list to the row the arrows reached.
    document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        // An empty field starts at home, where the palette's Local folder starts.
        if (props.value === '' && props.browse) {
          handled(event)
          replace('~/')
          return
        }
        if (!browser.isBrowsing()) return
        handled(event)
        move(event.key === 'ArrowDown' ? 1 : -1)
        return
      }
      case 'Tab': {
        if (!open() || event.shiftKey || event.altKey) return
        const row = active()
        if (row?.kind === 'up') {
          handled(event)
          run(row)
          return
        }
        const next = browser.complete(row?.entry)
        if (next === undefined || next === props.value) return
        handled(event)
        replace(next)
        return
      }
      case 'ArrowRight': {
        const row = active()
        if (row?.kind !== 'entry' || input?.selectionStart !== props.value.length) return
        handled(event)
        openRow(row)
        return
      }
      case 'Enter': {
        const row = active()
        if (row) {
          handled(event)
          run(row)
          return
        }
        if (!props.onCommit) return
        handled(event)
        commitTyped()
        return
      }
      case 'Escape': {
        if (!open()) return
        // The list closes first; a second Esc reaches the dialog around the field.
        handled(event)
        setDismissed(true)
        setHighlighted(-1)
        return
      }
    }
  }

  const browseLabel = () =>
    props.browseLabel ?? (mode() === 'file' ? 'Browse for a file' : 'Browse for a folder')
  /** A row picked in the list: focus returns to the field, where typing carries on. */
  const pick = (value: string | null) => {
    const row = rows().find((each) => rowValue(each) === value)
    if (!row) return
    input?.focus()
    run(row)
  }

  return (
    <div
      ref={(element: HTMLDivElement) => (root = element)}
      class={cn('relative min-w-0', props.class)}
      data-slot="path-picker"
      // The list stays open while focus is in the field or the list.
      onFocusIn={(event: FocusEvent) => {
        setFocused(true)
        if (event.target === input) return
        // In the list its own highlight leads; the field's comes back with typing or arrows.
        setHighlighted(-1)
        // The Browse button is not the list's: focus there closes it.
        if (!list?.contains(event.target as Node)) setDismissed(true)
      }}
      onFocusOut={(event: FocusEvent) => {
        if (root?.contains(event.relatedTarget as Node | null)) return
        setFocused(false)
        setHighlighted(-1)
        props.onBlur?.()
      }}
    >
      <InputGroup size={props.size}>
        <ComboboxField
          ref={(element: HTMLInputElement) => (input = element)}
          id={props.id}
          name={props.name}
          aria-label={props['aria-label']}
          aria-invalid={props['aria-invalid']}
          aria-describedby={props['aria-describedby']}
          listId={listId}
          open={open()}
          activeId={active() ? optionId(highlighted()) : undefined}
          placeholder={props.placeholder}
          disabled={props.disabled}
          readonly={props.readonly}
          required={props.required}
          value={props.value}
          onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => {
            const next = event.currentTarget.value
            // A path pasted from Finder or a shell replaces what was typed (T3's resolvePastedPath).
            const resolved = untrack(() => resolvePastedPath(props.value, next))
            if (resolved !== next) event.currentTarget.value = resolved
            setHighlighted(-1)
            setDismissed(false)
            props.onValueChange(resolved)
          }}
          onKeyDown={onKeyDown}
        />
        <Show when={props.pick && !props.readonly}>
          <InputGroupAddon align="inline-end">
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={browseLabel()}
              tooltip={browseLabel()}
              disabled={props.disabled || picking()}
              onClick={() => void browseNative()}
            >
              <FolderOpen aria-hidden="true" />
            </ActionButton>
          </InputGroupAddon>
        </Show>
      </InputGroup>
      <Show when={open()}>
        {/* The list under the field. A press on a row picks it and hands focus back to the
            field, so typing carries on after a click. */}
        <div
          ref={(element: HTMLDivElement) => (list = element)}
          data-slot="path-picker-list"
          class={cn(
            'mt-1 flex flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground',
            { 'absolute inset-x-0 top-full z-50 shadow-md': !props.inlineList }
          )}
          onKeyDown={(event: KeyboardEvent) => {
            // Esc in the list closes it and returns to the field.
            if (event.key !== 'Escape') return
            handled(event)
            setDismissed(true)
            input?.focus()
          }}
        >
          <Show when={listing()?.status === 'loading' && rows().length === 0}>
            <div class="p-4 text-center">
              <Spinner size="sm" label="Loading folders" />
            </div>
          </Show>
          <Show when={listing()?.status === 'failed' ? listing() : undefined}>
            {(failed) => (
              <div class="p-4 text-center">
                <Text tone="muted" role="status">
                  {(failed() as { message: string }).message}
                </Text>
              </div>
            )}
          </Show>
          <div class="max-h-60 scroll-py-1 overflow-x-hidden overflow-y-auto p-1">
            <Listbox
              id={listId}
              aria-label={mode() === 'file' ? 'Folders to look in' : 'Folders'}
              virtualFocus
              activation="manual"
              value={null}
              onValueChange={pick}
            >
              <For each={rows()}>
                {(row, index) => (
                  <ListboxItem
                    id={optionId(index())}
                    value={rowValue(row)}
                    index={index()}
                    // The field's highlight, drawn as the list's own while focus stays in the field.
                    data-highlighted={highlighted() === index() ? '' : undefined}
                    onMouseMove={() => setHighlighted(index())}
                  >
                    <Show
                      when={row.kind === 'entry' ? row.entry : undefined}
                      fallback={
                        <>
                          <CornerLeftUp class="text-muted-foreground" aria-hidden="true" />
                          <span class="min-w-0 flex-1 truncate">..</span>
                        </>
                      }
                    >
                      {(entry) => (
                        <>
                          <FileTypeIcon path={entry().name} folder class="size-4" />
                          <span class="min-w-0 flex-1 truncate">{entry().name}</span>
                          <Show when={mode() === 'folder'}>
                            <ActionButton
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              class="-me-1"
                              tabindex={-1}
                              aria-label={`Open ${entry().name}`}
                              tooltip="Open (Tab)"
                              onPointerDown={(event: PointerEvent) => event.stopPropagation()}
                              onClick={(event: MouseEvent) => {
                                event.preventDefault()
                                event.stopPropagation()
                                openRow(row)
                              }}
                            >
                              <ChevronRight aria-hidden="true" />
                            </ActionButton>
                          </Show>
                        </>
                      )}
                    </Show>
                  </ListboxItem>
                )}
              </For>
            </Listbox>
          </div>
        </div>
      </Show>
    </div>
  )
}
