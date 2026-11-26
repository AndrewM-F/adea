/*
 * The popups a headless page cannot show, drawn by ADEA over the live page: a `<select>`'s list,
 * a date picker, and the time, month, week and colour fields. The lane's page agent reports the
 * control and its options (lane-agent.ts); the choice goes back as an input event and the agent
 * sets it in the page, firing `input` and `change` as a person's choice would.
 */
import { Show, createEffect, createMemo, createSignal } from 'solid-js'

import { Button } from '@adea-ai/ui/components/ui/button'
import { DatePicker } from '@adea-ai/ui/components/ui/calendar'
import { Input } from '@adea-ai/ui/components/ui/input'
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
  const rect = message.rect as Record<string, unknown> | undefined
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
    rect: {
      x: number(rect?.x),
      y: number(rect?.y),
      width: number(rect?.width),
      height: number(rect?.height),
    },
    ...(options ? { options } : {}),
    ...(typeof message.selectedIndex === 'number' ? { selectedIndex: message.selectedIndex } : {}),
    value: text(message.value),
    min: text(message.min),
    max: text(message.max),
    step: text(message.step),
  }
}

const pad = (value: number) => String(value).padStart(2, '0')
const isoDate = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

/** An `<input type=date>` value as a local date, or null. */
export function dateFromValue(value: string | undefined): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '')
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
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
  const close = (open: boolean) => {
    if (!open) props.onClose()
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
        <Popover open onOpenChange={close} anchor={anchor} placement="bottom-start" gutter={4}>
          <PopoverContent hideArrow class="w-auto" aria-label="Page control">
            <div class="grid gap-2">
              <Show when={props.popup.control === 'date'}>
                <DatePicker
                  value={dateFromValue(draft())}
                  onValueChange={(date) => {
                    if (date) choose({ value: isoDate(date) })
                  }}
                />
              </Show>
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
          open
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
          <SelectContent aria-label="Options" />
        </Select>
      </div>
    </Show>
  )
}
