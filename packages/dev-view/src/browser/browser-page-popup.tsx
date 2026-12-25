/*
 * The popups a headless page cannot show, drawn by ADEA over the live page: a `<select>`'s list,
 * a date picker, and the time, month, week and colour fields. The lane's page agent reports the
 * control and its options (lane-agent.ts); the choice goes back as an input event and the agent
 * sets it in the page, firing `input` and `change` as a person's choice would.
 */
import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js'

import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Listbox, ListboxItem } from '@adea-ai/ui/components/ui/listbox'
import { Popover, PopoverContent } from '@adea-ai/ui/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from '@adea-ai/ui/components/ui/select'

export type PagePopupOption = Readonly<{
  index: number
  label: string
  disabled: boolean
  group: string
}>

export type PagePopup = Readonly<{
  id: string
  control: string
  rect: Readonly<{ x: number; y: number; width: number; height: number }>
  selectedIndex?: number
  options?: readonly PagePopupOption[]
  value?: string
  min?: string
  max?: string
  step?: string
}>

export type PagePopupChoice = Readonly<{ index: number } | { value: string }>

const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const text = (value: unknown) => (typeof value === 'string' ? value : '')

/** A popup control message from the lane, checked, or undefined. */
export function pagePopupFrom(message: Readonly<Record<string, unknown>>): PagePopup | undefined {
  if (message.kind !== 'popup' || typeof message.id !== 'string') return undefined
  if (typeof message.control !== 'string') return undefined
  const options = Array.isArray(message.options)
    ? message.options.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return []
        const option = entry as Record<string, unknown>
        if (typeof option.index !== 'number') return []
        return [
          {
            index: option.index,
            label: text(option.label),
            disabled: option.disabled === true,
            group: text(option.group),
          },
        ]
      })
    : undefined
  return {
    id: message.id,
    control: message.control,
    rect: rectFrom(message.rect),
    ...(options ? { options } : {}),
    ...(typeof message.selectedIndex === 'number' ? { selectedIndex: message.selectedIndex } : {}),
    value: text(message.value),
    min: text(message.min),
    max: text(message.max),
    step: text(message.step),
  }
}

/** What a text field's `<datalist>` offers for what is typed; no options closes the list. */
export type PageSuggestions = Readonly<{
  id: string
  rect: PagePopup['rect']
  options: readonly Readonly<{ value: string; label: string }>[]
}>

const rectFrom = (value: unknown): PagePopup['rect'] => {
  const rect = value as Record<string, unknown> | undefined
  return {
    x: number(rect?.x),
    y: number(rect?.y),
    width: number(rect?.width),
    height: number(rect?.height),
  }
}

/** A suggestions message from the lane, checked, or undefined when the list is to close. */
export function pageSuggestionsFrom(
  message: Readonly<Record<string, unknown>>
): PageSuggestions | undefined {
  if (typeof message.id !== 'string' || !message.id || !Array.isArray(message.options))
    return undefined
  const options = message.options.map((entry) => {
    const option = (entry ?? {}) as Record<string, unknown>
    return { value: text(option.value), label: text(option.label) }
  })
  return options.length > 0 ? { id: message.id, rect: rectFrom(message.rect), options } : undefined
}

/** The bubble that says why a form was not sent, at its field. */
export type PageNotice = Readonly<{ rect: PagePopup['rect']; text: string }>

export function pageNoticeFrom(message: Readonly<Record<string, unknown>>): PageNotice | undefined {
  const said = text(message.text)
  return said ? { rect: rectFrom(message.rect), text: said } : undefined
}

/** A page asking for a name and password (Basic sign-in), which Chrome's own window would ask. */
export type PageSignIn = Readonly<{ id: string; origin: string; wrong: boolean }>

export function pageSignInFrom(message: Readonly<Record<string, unknown>>): PageSignIn | undefined {
  return typeof message.id === 'string' && typeof message.origin === 'string'
    ? { id: message.id, origin: message.origin, wrong: message.wrong === true }
    : undefined
}

type Box = Readonly<{ x: number; y: number; width: number; height: number }>

/** The page's options as the Select's groups: consecutive options of one `<optgroup>` together. */
export function pagePopupGroups(
  options: readonly PagePopupOption[]
): { label: string; options: PagePopupOption[] }[] {
  const list: { label: string; options: PagePopupOption[] }[] = []
  for (const option of options) {
    const last = list.at(-1)
    if (last && last.label === option.group) last.options.push(option)
    else list.push({ label: option.group, options: [option] })
  }
  return list
}

export function BrowserPagePopup(props: {
  popup: PagePopup
  /** The control's box in the pane's client pixels (the date, time and colour popover). */
  anchor: () => Box | undefined
  /** The control's box inside the viewport element (the select list's trigger). */
  anchorInViewport: () => Box | undefined
  onChoose: (choice: PagePopupChoice) => void
  onClose: () => void
}) {
  const [draft, setDraft] = createSignal(props.popup.value ?? '')
  // Opened once it is there: a popup that is born open leaves the keyboard with the page.
  const [open, setOpen] = createSignal(false)
  onSettled(() => {
    setOpen(true)
  })
  const anchor = {
    getBoundingClientRect: () => {
      const box = props.anchor() ?? { x: 0, y: 0, width: 0, height: 0 }
      return new DOMRect(box.x, box.y, box.width, box.height)
    },
  }
  const groups = createMemo(() => pagePopupGroups(props.popup.options ?? []))
  const selected = createMemo(() =>
    (props.popup.options ?? []).find((option) => option.index === props.popup.selectedIndex)
  )
  const choose = (choice: PagePopupChoice) => {
    props.onChoose(choice)
    props.onClose()
  }
  const close = (next: boolean) => {
    if (!next) props.onClose()
  }
  // The trigger sits over the control: its box goes in as custom properties, as the picker's
  // outline does, since the box changes with every frame's scroll and zoom.
  let triggerBox: HTMLDivElement | undefined
  createEffect(
    () => props.anchorInViewport(),
    (box) => {
      if (!triggerBox || !box) return
      triggerBox.style.setProperty('--popup-left', `${box.x}px`)
      triggerBox.style.setProperty('--popup-top', `${box.y}px`)
      triggerBox.style.setProperty('--popup-width', `${Math.max(1, box.width)}px`)
      triggerBox.style.setProperty('--popup-height', `${Math.max(1, box.height)}px`)
    }
  )
  return (
    <Show
      when={props.popup.control === 'select'}
      fallback={
        <Popover
          open={open()}
          onOpenChange={close}
          anchor={anchor}
          placement="bottom-start"
          gutter={4}
        >
          <PopoverContent hideArrow class="w-auto" aria-label="Page control">
            <div class="grid grid-cols-1 gap-2">
              {/* The native date field already provides its own picker and constraint validation. */}
              <form
                class="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  choose({ value: draft() })
                }}
              >
                <Input
                  type={props.popup.control}
                  value={draft()}
                  min={props.popup.min || undefined}
                  max={props.popup.max || undefined}
                  step={props.popup.step || undefined}
                  aria-label="Value"
                  onInput={(event) => setDraft(event.currentTarget.value)}
                />
                <Button type="submit" size="sm">
                  Set
                </Button>
              </form>
            </div>
          </PopoverContent>
        </Popover>
      }
    >
      {/* The page's own select, drawn by ADEA: a trigger laid over the control opens the list. */}
      <div class="dev-browser__popup-anchor" ref={(element) => (triggerBox = element)}>
        <Select<PagePopupOption, { label: string; options: PagePopupOption[] }>
          class="h-full"
          open={open()}
          onOpenChange={close}
          options={groups()}
          optionGroupChildren="options"
          optionValue="index"
          optionTextValue="label"
          optionDisabled="disabled"
          value={selected() ?? null}
          onChange={(option) => {
            if (option) choose({ index: option.index })
          }}
          placement="bottom-start"
          gutter={4}
          itemComponent={(item) => (
            <SelectItem item={item.item}>{item.item.rawValue.label || ' '}</SelectItem>
          )}
          sectionComponent={(section) => (
            <Show when={section.section.rawValue.label}>
              <SelectLabel>{section.section.rawValue.label}</SelectLabel>
            </Show>
          )}
        >
          <SelectTrigger hideIcon aria-label="Page list" tabindex={-1} />
          {/* The page's control can be a few pixels wide: the list is as wide as its options need. */}
          <SelectContent
            aria-label="Options"
            class="w-max min-w-(--anchor-width) max-w-(--available-width)"
          />
        </Select>
      </div>
    </Show>
  )
}

/** Places an element over a box of the page through custom properties, as the select's trigger. */
function followBox(element: () => HTMLElement | undefined, box: () => Box | undefined): void {
  createEffect(box, (at) => {
    const target = element()
    if (!target || !at) return
    target.style.setProperty('--popup-left', `${at.x}px`)
    target.style.setProperty('--popup-top', `${at.y + at.height}px`)
    target.style.setProperty('--popup-width', `${Math.max(1, at.width)}px`)
  })
}

/**
 * A field's suggestions under it. The keyboard stays with the page, which keeps taking what is
 * typed; the viewport moves the active one with the arrow keys and chooses it with Enter.
 */
export function BrowserPageSuggestions(props: {
  suggestions: PageSuggestions
  active: number
  listId: string
  anchorInViewport: () => Box | undefined
  onChoose: (index: number) => void
}) {
  let list: HTMLDivElement | undefined
  followBox(
    () => list,
    () => props.anchorInViewport()
  )
  createEffect(
    () => props.active,
    (active) =>
      list?.querySelectorAll('[role="option"]')[active]?.scrollIntoView?.({ block: 'nearest' })
  )
  return (
    <div ref={(element) => (list = element)} class="dev-browser__suggestions">
      <Listbox
        id={props.listId}
        aria-label="Suggestions"
        virtualFocus
        activation="manual"
        value={null}
        onValueChange={(value) => props.onChoose(Number(value))}
      >
        <For each={props.suggestions.options}>
          {(option, index) => (
            <ListboxItem
              id={`${props.listId}-${index()}`}
              value={String(index())}
              index={index()}
              // The page's highlight, drawn as the list's own while the keyboard stays there.
              data-highlighted={props.active === index() ? '' : undefined}
              // A press takes the focus from the page before the click comes.
              onMouseDown={(event) => event.preventDefault()}
            >
              <span class="min-w-0 flex-1 truncate">{option.value}</span>
              <Show when={option.label}>
                <span class="dev-terminal-muted">{option.label}</span>
              </Show>
            </ListboxItem>
          )}
        </For>
      </Listbox>
    </div>
  )
}

export function BrowserPageNotice(props: {
  notice: PageNotice
  anchorInViewport: () => Box | undefined
}) {
  let bubble: HTMLDivElement | undefined
  followBox(
    () => bubble,
    () => props.anchorInViewport()
  )
  return (
    <div ref={(element) => (bubble = element)} class="dev-browser__notice" role="status">
      {props.notice.text}
    </div>
  )
}

export function BrowserPageSignIn(props: {
  signIn: PageSignIn
  onSubmit: (credentials: Readonly<{ username: string; password: string }>) => void
  onCancel: () => void
}) {
  const [username, setUsername] = createSignal('')
  const [password, setPassword] = createSignal('')
  let form: HTMLFormElement | undefined
  onSettled(() => {
    form?.querySelector('input')?.focus()
  })
  return (
    <div class="dev-browser__sign-in">
      <form
        ref={(element) => (form = element)}
        class="grid w-full max-w-sm grid-cols-1 gap-2 rounded-lg border border-border bg-card p-4 text-card-foreground shadow-lg"
        aria-label={`Sign in to ${props.signIn.origin}`}
        onSubmit={(event) => {
          event.preventDefault()
          props.onSubmit({ username: username(), password: password() })
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          props.onCancel()
        }}
      >
        <p class="wrap-anywhere">{props.signIn.origin} asks for a name and password.</p>
        <FormField label="Name">
          <Input
            type="text"
            value={username()}
            maxlength={512}
            autocomplete="off"
            onInput={(event) => setUsername(event.currentTarget.value)}
          />
        </FormField>
        <FormField
          label="Password"
          error={props.signIn.wrong ? 'That name or password was not accepted.' : undefined}
        >
          <Input
            type="password"
            value={password()}
            maxlength={512}
            autocomplete="off"
            onInput={(event) => setPassword(event.currentTarget.value)}
          />
        </FormField>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => props.onCancel()}>
            Cancel
          </Button>
          <Button type="submit" size="sm">
            Sign in
          </Button>
        </div>
      </form>
    </div>
  )
}
