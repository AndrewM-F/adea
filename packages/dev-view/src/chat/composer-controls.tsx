import { Brain, ChevronDown } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { MenuSearch } from '@adea-ai/app-ui/components/menu-search'
import { PromptInputControl } from '@adea-ai/ui/components/composites/prompt-input'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'

/**
 * The composer toolbar's controls, shared by Agent view's conversation composer and Dev view's
 * chat composer so both read the same: one compact pill per choice (machine, model, reasoning,
 * payer, agent), each an icon and a short value over a menu that opens above the composer.
 *
 * In a narrow composer the value truncates, and below the composer's container breakpoint a pill
 * with an icon shows only the icon (app-ui base.css); its tooltip still names the choice in full.
 */

export type ComposerPillOption = Readonly<{ value: string; label: string }>

export type ComposerPillProps = Readonly<{
  /** What the pill chooses: its menu's heading and the first half of its name. */
  label: string
  value: string
  options: readonly ComposerPillOption[]
  /** Shown when `value` is not one of the options. */
  placeholder?: string
  /** No handler, no menu: the pill states the choice and cannot change it. */
  onChange?: (value: string) => void
  icon?: JSX.Element
}>

/** The pill's face: its icon, then the value, truncating first. */
function PillFace(props: { icon?: JSX.Element; text: string }) {
  return (
    <>
      {props.icon}
      {/* Bounded like the model pill, so one long name leaves the other pills readable. */}
      <span data-control-label="" class="max-w-48">
        {props.text}
      </span>
    </>
  )
}

/** A pill that states a choice it cannot change, such as a model with one reasoning level. */
export function ComposerStaticPill(
  props: Readonly<{ label: string; text: string; icon?: JSX.Element; title?: string }>
): JSX.Element {
  return (
    <PromptInputControl
      type="button"
      class="shrink"
      aria-disabled="true"
      aria-label={`${props.label}: ${props.text}`}
      title={props.title ?? `${props.label}: ${props.text}`}
    >
      <PillFace icon={props.icon} text={props.text} />
    </PromptInputControl>
  )
}

/**
 * A pill whose menu the host draws, for choices that need more than a radio list (a detail line
 * per option, a note under the list). The accessible name is "Label: Text".
 */
export function ComposerMenuPill(
  props: Readonly<{
    label: string
    text: string
    icon?: JSX.Element
    /** The tooltip's lead; defaults to the label. */
    title?: string
    disabled?: boolean
    children: JSX.Element
  }>
): JSX.Element {
  const [open, setOpen] = createSignal(false)
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} placement="top-start" gutter={6}>
      <DropdownMenuTrigger
        as={PromptInputControl}
        class="shrink"
        disabled={props.disabled}
        aria-label={`${props.label}: ${props.text}`}
        title={`${props.title ?? props.label}: ${props.text}`}
      >
        <PillFace icon={props.icon} text={props.text} />
        <ChevronDown aria-hidden="true" class="shrink-0" />
      </DropdownMenuTrigger>
      {/* The menu is drawn inside the composer's footer, which focuses the text field on a click that
          is not on a control: that took focus from the menu and closed it, even for a row that
          keeps it open. */}
      <DropdownMenuContent
        hideArrow
        class="w-72"
        onClick={(event: MouseEvent) => event.stopPropagation()}
      >
        {props.children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * One choice from a list (agent, mode, harness, location): a pill over a radio menu, in place of a
 * labelled native select. The accessible name is "Label: Value", so the choice is announced
 * without a visible label beside it.
 */
export function ComposerPill(props: ComposerPillProps): JSX.Element {
  const current = () =>
    props.options.find((option) => option.value === props.value)?.label ??
    props.placeholder ??
    props.label
  return (
    <Show
      when={props.onChange}
      fallback={<ComposerStaticPill label={props.label} text={current()} icon={props.icon} />}
    >
      {(onChange) => (
        <ComposerMenuPill label={props.label} text={current()} icon={props.icon}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>{props.label}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={props.value}
              onChange={(value: unknown) => {
                if (typeof value === 'string') onChange()(value)
              }}
            >
              <MenuSearch items={props.options} text={(option) => option.label}>
                {(shown) => (
                  // Keyed by value: a host rebuilds its options on every live update, and rows
                  // keyed by object were torn down under the pointer while the menu was open.
                  <For each={shown()} keyed={(option) => option.value}>
                    {(option) => (
                      <DropdownMenuRadioItem value={option().value} closeOnSelect>
                        <span class="truncate">{option().label}</span>
                      </DropdownMenuRadioItem>
                    )}
                  </For>
                )}
              </MenuSearch>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </ComposerMenuPill>
      )}
    </Show>
  )
}

export type ComposerEffortOption = Readonly<{ id: string; label: string }>

const effortIcon = () => <Brain aria-hidden="true" />

/**
 * The reasoning pill. It always names a real level: the one picked, else the level the host
 * pre-selects (the harness's own default), so there is no "default" row to pick. A model with one
 * level states it and cannot change it; a model with none draws no pill.
 */
export function ComposerEffortPill(
  props: Readonly<{
    options: readonly ComposerEffortOption[]
    /** The level in effect: the pick, else the pre-selected default. */
    value: string | undefined
    onChange?: (level: string) => void
  }>
): JSX.Element {
  const text = () =>
    props.options.find((option) => option.id === props.value)?.label ??
    props.options[0]?.label ??
    ''
  return (
    <Show
      when={props.onChange && props.options.length > 1 ? props.onChange : undefined}
      fallback={
        <Show when={props.options.length > 0}>
          <ComposerStaticPill label="Reasoning" text={text()} icon={effortIcon()} />
        </Show>
      }
    >
      {(onChange) => (
        <ComposerPill
          label="Reasoning"
          icon={effortIcon()}
          value={props.value ?? ''}
          options={props.options.map((option) => ({ value: option.id, label: option.label }))}
          onChange={(value) => onChange()(value)}
        />
      )}
    </Show>
  )
}
