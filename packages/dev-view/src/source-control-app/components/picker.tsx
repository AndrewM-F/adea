/* A searchable multi-select in a popover: people or labels. The host owns
 * what a toggle does — apply immediately (details panel) or collect locally
 * (new pull request). */
import { matchesSearch } from '@adea-ai/ui/lib/text'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Empty, EmptyContent, EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Check, Settings2 } from '@lucide/solid'
import { For, Show, createSignal, onCleanup } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { createReadResource } from '../resource'
import { errorText } from '../client'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

export type PickerOption = Readonly<{ value: string; hint?: string }>

export function Picker(props: {
  /** Plural noun for labels and announcements: "reviewers", "labels". */
  noun: string
  searchLabel: string
  selected: readonly string[]
  disabled?: boolean
  /** `icon` for a section header, `field` for a form row. */
  trigger: 'icon' | 'field'
  load(query: string): Promise<readonly PickerOption[]>
  onToggle(value: string, selected: boolean): void
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  // The load follows a pause in typing: each one can start the provider's command line tool.
  const [search, setSearch] = createSignal('')
  let typing: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(typing))
  const [options, { refetch }] = createReadResource(
    () => (open() ? { query: search() } : undefined),
    (source) => props.load(source.query),
    // The list keeps the previous page while the next query loads (see below).
    { identity: 'any' }
  )
  return (
    <Popover
      open={open()}
      onOpenChange={(next) => {
        // The search belongs to one opening: the next one shows the whole list.
        if (!next) {
          clearTimeout(typing)
          setQuery('')
          setSearch('')
        }
        setOpen(next)
      }}
      placement={props.trigger === 'icon' ? 'left-start' : 'bottom-start'}
    >
      <Show
        when={props.trigger === 'icon'}
        fallback={
          <PopoverTrigger
            as={Button}
            type="button"
            variant="outline"
            size="sm"
            class="w-full justify-start"
            disabled={props.disabled}
          >
            <span class="dev-scm-truncate">
              {props.selected.length > 0 ? props.selected.join(', ') : `Add ${props.noun}`}
            </span>
          </PopoverTrigger>
        }
      >
        <PopoverTrigger
          as={ActionButton}
          type="button"
          variant="ghost"
          size="icon-xs"
          tooltip={`Edit ${props.noun}`}
          aria-label={`Edit ${props.noun}`}
          disabled={props.disabled}
        >
          <Settings2 aria-hidden="true" />
        </PopoverTrigger>
      </Show>
      <PopoverContent hideArrow>
        <div class="dev-scm-picker">
          <Input
            type="search"
            placeholder={props.searchLabel}
            aria-label={props.searchLabel}
            value={query()}
            onInput={(event) => {
              const value = event.currentTarget.value
              setQuery(value)
              clearTimeout(typing)
              typing = setTimeout(() => setSearch(value), 200)
            }}
          />
          <div class="dev-scm-picker__list" role="group" aria-label={`Choose ${props.noun}`}>
            {/* A refetch keeps the rendered list mounted and updates it in
                place: `options()` holds the previous page while `loading`, so
                the loading indicator is only for the first load — swapping the
                menu for it on every keystroke read as the menu flickering. */}
            <Show when={options.error}>
              <Empty data-scm-picker-error="">
                <EmptyDescription>{errorText(options.error)}</EmptyDescription>
                <EmptyContent>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={props.disabled || options.loading}
                    onClick={() => void refetch()}
                  >
                    Try again
                  </Button>
                </EmptyContent>
              </Empty>
            </Show>
            <Show
              when={!options.error && options() !== undefined}
              fallback={
                <Show when={!options.error}>
                  <LoadingIndicator label="Loading" />
                </Show>
              }
            >
              <For each={options() ?? []} keyed={(option) => option.value}>
                {(option) => {
                  const selected = () => props.selected.includes(option().value)
                  return (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="w-full justify-start"
                      aria-pressed={selected() ? 'true' : 'false'}
                      // Not `disabled`: while a choice is saved that would drop its focus.
                      aria-disabled={props.disabled ? 'true' : undefined}
                      onClick={() => {
                        if (!props.disabled) props.onToggle(option().value, !selected())
                      }}
                    >
                      <Show
                        when={selected()}
                        fallback={<span class="size-4 shrink-0" aria-hidden="true" />}
                      >
                        <Check aria-hidden="true" />
                      </Show>
                      <span class="dev-scm-truncate" title={option().value}>
                        {option().value}
                      </span>
                      <Show when={option().hint}>
                        <span class="dev-scm-caption dev-scm-truncate flex-1 text-start">
                          {option().hint}
                        </span>
                      </Show>
                    </Button>
                  )
                }}
              </For>
              <Show when={(options() ?? []).length === 0 && !options.error}>
                <span class="dev-scm-caption">No matches.</span>
              </Show>
            </Show>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function peopleLoader(
  load: (query: string) => Promise<{ items: readonly { login: string; name?: string }[] }>,
  exclude?: string
) {
  return async (query: string): Promise<readonly PickerOption[]> =>
    (await load(query)).items
      .filter((user) => user.login !== exclude)
      .map((user) => ({ value: user.login, ...(user.name ? { hint: user.name } : {}) }))
}

export function labelLoader(
  load: () => Promise<{ items: readonly { name: string; description?: string }[] }>
) {
  return async (query: string): Promise<readonly PickerOption[]> =>
    (await load()).items
      .filter((label) => matchesSearch(label.name, query))
      .map((label) => ({
        value: label.name,
        ...(label.description ? { hint: label.description } : {}),
      }))
}
