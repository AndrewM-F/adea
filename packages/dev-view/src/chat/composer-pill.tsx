import { ChevronDown } from '@lucide/solid'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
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

/**
 * One launch choice in the composer footer (agent, mode, harness, reasoning,
 * location): T3's ComposerControl pill over a radio menu, in place of a
 * labelled native select. The accessible name is "Label: Value", so the
 * choice is announced without a visible label beside it.
 *
 * In a narrow composer the value truncates, and below the composer's
 * container breakpoint a pill with an icon shows only the icon (app-ui
 * base.css); its tooltip still names the choice in full.
 */
export function ComposerPill(props: ComposerPillProps): JSX.Element {
  const current = () =>
    props.options.find((option) => option.value === props.value)?.label ??
    props.placeholder ??
    props.label
  const content = () => (
    <>
      {props.icon}
      <span data-control-label="">{current()}</span>
    </>
  )
  return (
    <Show
      when={props.onChange}
      fallback={
        <PromptInputControl
          type="button"
          class="shrink"
          aria-disabled="true"
          aria-label={`${props.label}: ${current()}`}
          title={`${props.label}: ${current()}`}
        >
          {content()}
        </PromptInputControl>
      }
    >
      {(onChange) => (
        <DropdownMenu placement="top-start" gutter={6}>
          <DropdownMenuTrigger
            as={PromptInputControl}
            class="shrink"
            aria-label={`${props.label}: ${current()}`}
            title={`${props.label}: ${current()}`}
          >
            {content()}
            <ChevronDown aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent hideArrow>
            <DropdownMenuGroup>
              <DropdownMenuLabel>{props.label}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={props.value}
                onChange={(value: unknown) => {
                  if (typeof value === 'string') onChange()(value)
                }}
              >
                <For each={props.options}>
                  {(option) => (
                    <DropdownMenuRadioItem value={option.value} closeOnSelect>
                      {option.label}
                    </DropdownMenuRadioItem>
                  )}
                </For>
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </Show>
  )
}
