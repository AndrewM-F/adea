/*
 * What `@` offers in a Roam composer, drawn in the composer's `mentions` slot. The field keeps
 * focus: it hands its keys to `onKeyDown` first, which answers whether the list took the key. A
 * pick gives the part to send, unchanged; a name typed without a pick never becomes a mention.
 */
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamMentionGroup,
  RoamMentionPart,
  RoamMentionsOps,
  RoamMentionSuggestion,
} from '@adea-ai/types/roam/mentions'
import { FileTypeIcon } from '@adea-ai/dev-view/file-icons'
import { ComposerMenu } from '@adea-ai/ui/components/conversation'
import {
  Listbox,
  ListboxGroup,
  ListboxGroupLabel,
  ListboxItem,
} from '@adea-ai/ui/components/ui/listbox'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { FileText, Folder, MessageSquare, User } from '@lucide/solid'
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Accessor,
} from 'solid-js'

import { wasCancelled } from './file-transfer'

const GROUPS: readonly Readonly<{ group: RoamMentionGroup; label: string }>[] = [
  { group: 'people', label: 'People' },
  { group: 'files', label: 'Files' },
  { group: 'things', label: 'Content' },
  { group: 'sessions', label: 'Sessions' },
  { group: 'places', label: 'Projects' },
]
const SEARCH_DELAY_MS = 120
/** What a thing is, by Roam's name for its kind; anything else shows no word. */
const THINGS: Readonly<Record<string, string>> = {
  'pi.markdown-documents.document': 'Document',
  'pi.canvas.board': 'Board',
  'pi.html-widgets.widget': 'Widget',
}
const hintOf = ({ group, hint }: RoamMentionSuggestion) =>
  group === 'things' ? THINGS[hint ?? ''] : hint

type Row = Readonly<{ suggestion: RoamMentionSuggestion; index: number }>
type Section = Readonly<{ group: RoamMentionGroup; label: string; rows: readonly Row[] }>

export type RoamMentionPicker = Readonly<{
  open: Accessor<boolean>
  busy: Accessor<boolean>
  /** Groups that could not be read, in the list's own words. */
  missing: Accessor<readonly string[]>
  sections: Accessor<readonly Section[]>
  active: Accessor<number>
  listId: string
  optionId(index: number): string
  /** The highlighted option, for the field's `aria-activedescendant`. */
  activeId: Accessor<string | undefined>
  highlight(index: number): void
  pick(index: number): void
  /** Gives the list the field's key. True when the list used it. */
  onKeyDown(event: KeyboardEvent): boolean
}>

export function createRoamMentionPicker(
  options: Readonly<{
    roam: RoamConnection<RoamMentionsOps>
    /** The text after `@`; undefined while the caret is not in a mention. */
    query: Accessor<string | undefined>
    workspace: Accessor<string | undefined>
    /** Where the conversation works; without it no files are offered. */
    location: Accessor<Readonly<{ machine: string; folder: string }> | undefined>
    onPick: (part: RoamMentionPart) => void
  }>
): RoamMentionPicker {
  type Found = Readonly<{
    suggestions: readonly RoamMentionSuggestion[]
    failed: readonly RoamMentionGroup[]
  }>
  const [found, setFound] = createSignal<Found>()
  const [busy, setBusy] = createSignal(false)
  const [active, setActive] = createSignal(0)
  const [dismissed, setDismissed] = createSignal(false)
  const listId = `roam-mentions-${createUniqueId()}`
  const optionId = (index: number) => `${listId}-${index}`

  createEffect(
    () => ({
      query: options.query(),
      workspace: options.workspace(),
      location: options.location(),
    }),
    ({ query, workspace, location }) => {
      if (query === undefined) {
        setFound(undefined)
        setBusy(false)
        setDismissed(false)
        return
      }
      setBusy(true)
      const controller = new AbortController()
      const timer = setTimeout(() => {
        const input = {
          query: query.slice(0, 200),
          ...(workspace === undefined ? {} : { workspace }),
          ...(location === undefined ? {} : { location }),
        }
        options.roam.call('mentions.search', input, { signal: controller.signal }).then(
          (answer) => {
            if (controller.signal.aborted) return
            setFound(answer)
            setActive(0)
            setBusy(false)
          },
          (error: unknown) => {
            if (controller.signal.aborted || wasCancelled(error)) return
            setFound({ suggestions: [], failed: GROUPS.map(({ group }) => group) })
            setBusy(false)
          }
        )
      }, SEARCH_DELAY_MS)
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    }
  )

  const sections = createMemo<readonly Section[]>(() => {
    const all = found()?.suggestions ?? []
    let index = 0
    return GROUPS.flatMap(({ group, label }) => {
      const rows = all
        .filter((each) => each.group === group)
        .map((suggestion) => ({ suggestion, index: index++ }))
      return rows.length > 0 ? [{ group, label, rows }] : []
    })
  })
  const rows = () => sections().flatMap((section) => section.rows)
  const missing = () =>
    GROUPS.filter(({ group }) => found()?.failed.includes(group)).map(({ label }) => label)
  const open = () =>
    options.query() !== undefined &&
    !dismissed() &&
    (rows().length > 0 || missing().length > 0 || (busy() && found() === undefined))

  const pick = (index: number) => {
    const row = rows()[index]
    if (!row) return
    setDismissed(true)
    options.onPick(row.suggestion.part)
  }

  return {
    open,
    busy,
    missing,
    sections,
    active,
    listId,
    optionId,
    activeId: () => (open() && rows()[active()] ? optionId(active()) : undefined),
    highlight: setActive,
    pick,
    onKeyDown(event) {
      if (event.isComposing || !open()) return false
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(true)
        return true
      }
      const count = rows().length
      if (count === 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
        return false
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setActive((at) => (at + (event.key === 'ArrowDown' ? 1 : -1) + count) % count)
        return true
      }
      // Rows for an older query are not picked by a key meant for the newer one.
      if ((event.key === 'Enter' || event.key === 'Tab') && !busy()) {
        event.preventDefault()
        pick(active())
        return true
      }
      return false
    },
  }
}

function MentionIcon(props: { suggestion: RoamMentionSuggestion }) {
  const label = () => props.suggestion.part.label
  switch (props.suggestion.group) {
    case 'files':
      return (
        <FileTypeIcon
          path={label().replace(/\/$/, '')}
          folder={label().endsWith('/')}
          class="size-4"
        />
      )
    case 'people':
      return <User class="text-muted-foreground" aria-hidden="true" />
    case 'sessions':
      return <MessageSquare class="text-muted-foreground" aria-hidden="true" />
    case 'things':
      return <FileText class="text-muted-foreground" aria-hidden="true" />
    case 'places':
      return <Folder class="text-muted-foreground" aria-hidden="true" />
  }
}

export function RoamMentionList(props: { picker: RoamMentionPicker }) {
  return (
    <Show when={props.picker.open()}>
      <ComposerMenu label="Mention" class="w-full max-w-md">
        <Show when={props.picker.busy() && props.picker.sections().length === 0}>
          <div class="flex justify-center p-3">
            <Spinner size="sm" label="Searching" />
          </div>
        </Show>
        <Listbox
          id={props.picker.listId}
          aria-label="Mention"
          virtualFocus
          activation="manual"
          value={null}
          onValueChange={(value: string | null) => {
            if (value !== null) props.picker.pick(Number(value))
          }}
        >
          <For each={props.picker.sections()}>
            {(section) => (
              <ListboxGroup>
                <ListboxGroupLabel>{section.label}</ListboxGroupLabel>
                <For each={section.rows}>
                  {(row) => (
                    <ListboxItem
                      id={props.picker.optionId(row.index)}
                      value={String(row.index)}
                      index={row.index}
                      data-highlighted={props.picker.active() === row.index ? '' : undefined}
                      // The field keeps focus and its caret.
                      onPointerDown={(event: PointerEvent) => event.preventDefault()}
                      onMouseMove={() => props.picker.highlight(row.index)}
                    >
                      <MentionIcon suggestion={row.suggestion} />
                      <span class="min-w-0 flex-1 truncate" title={row.suggestion.part.label}>
                        {row.suggestion.part.label}
                      </span>
                      <Show when={hintOf(row.suggestion)}>
                        {(hint) => (
                          <span class="max-w-32 truncate text-xs text-muted-foreground">
                            {hint()}
                          </span>
                        )}
                      </Show>
                    </ListboxItem>
                  )}
                </For>
              </ListboxGroup>
            )}
          </For>
        </Listbox>
        <Show when={props.picker.missing().length > 0}>
          <Text tone="muted" variant="caption" class="mx-2 my-1" role="status">
            {`Could not read: ${props.picker.missing().join(', ')}`}
          </Text>
        </Show>
      </ComposerMenu>
    </Show>
  )
}
