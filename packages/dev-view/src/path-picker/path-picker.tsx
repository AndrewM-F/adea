/*
 * PathPicker: the one field the app uses for a folder or file on this device. A text field with
 * the Add project palette's folder typeahead (type `/` or `~/` and the folders in that directory
 * list under it, filtered as you type) and a Browse button that opens the host's native picker.
 * The list is the palette's own Command list; the field drives its highlight.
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
import { Command, CommandItem, CommandList, CommandStatus } from '@adea-ai/ui/components/ui/command'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { ChevronRight, CornerLeftUp, Folder, FolderOpen } from '@lucide/solid'
import { For, Show, createMemo, createSignal, createUniqueId, onCleanup, untrack } from 'solid-js'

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
  /** The field lost focus (a press in its list keeps it). */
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
  class?: string
  /** The Browse button's name; "Browse for a folder" or "Browse for a file" by default. */
  browseLabel?: string
}>

/** The folders under the typed directory: ".." first, then the matches. */
type Row = Readonly<{ kind: 'up' }> | Readonly<{ kind: 'entry'; entry: FilesystemBrowseEntry }>

const UP_VALUE = 'path:up'
/** The highlight before the arrows move it: no row, so Enter names the typed path. */
const NO_ROW = 'path:none'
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
    setHighlighted(current < 0 ? (step === 1 ? 0 : count - 1) : (current + step + count) % count)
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
  const highlightedValue = () => {
    const row = active()
    return row ? rowValue(row) : NO_ROW
  }

  return (
    <div class={cn('relative min-w-0', props.class)} data-slot="path-picker">
      <InputGroup size={props.size}>
        <InputGroupInput
          ref={(element: HTMLInputElement) => (input = element)}
          id={props.id}
          name={props.name}
          aria-label={props['aria-label']}
          aria-invalid={props['aria-invalid']}
          aria-describedby={props['aria-describedby']}
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={active() ? optionId(highlighted()) : undefined}
          aria-expanded={open() ? 'true' : 'false'}
          autocomplete="off"
          spellcheck={false}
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
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false)
            setHighlighted(-1)
            props.onBlur?.()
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
        {/* The palette's list under the field; a press on a row keeps focus in the field, so typing
            carries on after a click. */}
        <div
          data-slot="path-picker-list"
          class="absolute inset-x-0 top-full z-50 mt-1 overflow-hidden rounded-xl border border-border shadow-md"
        >
          <Command
            label={mode() === 'file' ? 'Folders to look in' : 'Folders'}
            shouldFilter={false}
            value={highlightedValue()}
          >
            <Show when={listing()?.status === 'loading' && rows().length === 0}>
              <CommandStatus>
                <Spinner label="Loading folders" />
              </CommandStatus>
            </Show>
            <Show when={listing()?.status === 'failed' ? listing() : undefined}>
              {(failed) => (
                <CommandStatus role="status">
                  {(failed() as { message: string }).message}
                </CommandStatus>
              )}
            </Show>
            <CommandList id={listId} class="max-h-60">
              <For each={rows()}>
                {(row, index) => (
                  <CommandItem
                    id={optionId(index())}
                    value={rowValue(row)}
                    onMouseMove={() => setHighlighted(index())}
                    onMouseDown={(event: MouseEvent) => event.preventDefault()}
                    onSelect={() => run(row)}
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
                          <Folder class="text-muted-foreground" aria-hidden="true" />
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
                  </CommandItem>
                )}
              </For>
            </CommandList>
          </Command>
        </div>
      </Show>
    </div>
  )
}
