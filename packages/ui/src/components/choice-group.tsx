import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

export type ChoiceGroupOption<Value extends string> = Readonly<{
  value: Value
  label: string
  icon?: JSX.Element
  disabled?: boolean
}>

export type ChoiceGroupProps<Value extends string> = {
  'aria-label': string
  value: Value
  options: readonly ChoiceGroupOption<Value>[]
  onChange(value: Value): void
  disabled?: boolean
  size?: 'xs' | 'sm' | 'md'
  /** For a touch screen: each option is at least 44px high there. */
  touchTarget?: 'comfortable'
}

/**
 * One choice out of two or three, as a joined row of buttons.
 *
 * The app's standard for a setting with a handful of choices: every option is
 * visible and one click away. A dropdown is for a long or open-ended list, or a
 * spot too narrow for the buttons. One option is always selected: pressing the
 * selected button again keeps it. In a spot narrower than its buttons the labels
 * truncate, so the row never runs out of its container.
 */
export function ChoiceGroup<Value extends string>(props: ChoiceGroupProps<Value>) {
  return (
    <ToggleGroup
      attached
      data-touch-target={props.touchTarget}
      class="max-w-full"
      aria-label={props['aria-label']}
      value={props.value}
      disabled={props.disabled}
      onChange={(value: string | null) => {
        const option = props.options.find((candidate) => candidate.value === value)
        if (option && option.value !== props.value) props.onChange(option.value)
      }}
    >
      <For each={props.options}>
        {(option) => (
          <ToggleGroupItem
            value={option.value}
            variant="outline"
            size={props.size ?? 'sm'}
            disabled={option.disabled}
            class="min-w-0 shrink"
          >
            <Show when={option.icon}>{(icon) => <>{icon()}</>}</Show>
            <span class="truncate" title={option.label}>
              {option.label}
            </span>
          </ToggleGroupItem>
        )}
      </For>
    </ToggleGroup>
  )
}
