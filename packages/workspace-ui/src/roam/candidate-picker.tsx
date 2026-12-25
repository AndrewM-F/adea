import type { RoamCandidate } from '@adea-ai/types/roam/people'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
} from '@adea-ai/ui/components/ui/combobox'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import type { JSX } from '@solidjs/web'
import { createSignal, Show } from 'solid-js'

import { typeOn } from './keep-place'

const keyOf = (candidate: RoamCandidate) => `${candidate.kind}/${candidate.id}`
const textOf = (candidate: RoamCandidate) =>
  candidate.kind === 'group' ? `${candidate.name} (group)` : candidate.name
const matches = (name: string, typed: string) =>
  name.toLowerCase().includes(typed.trim().toLowerCase())

/** Finds one person or group in a list that can be long. */
export function CandidatePicker(props: {
  label: string
  candidates: readonly RoamCandidate[]
  disabled?: boolean
  /** Answers whether it was added; the choice then clears. */
  onAdd(candidate: RoamCandidate): Promise<boolean>
  children?: JSX.Element
}) {
  const [chosen, setChosen] = createSignal<string>()
  const [search, setSearch] = createSignal('')
  const candidate = () => props.candidates.find((option) => keyOf(option) === chosen())
  const add = () => {
    const who = candidate()
    if (who)
      void props.onAdd(who).then((added) => {
        if (!added) return
        setChosen(undefined)
        typeOn(form)
      })
  }
  let form: HTMLElement | undefined
  return (
    <div
      ref={(element) => {
        form = element
      }}
      class="flex w-full flex-wrap items-center gap-2"
    >
      <Combobox<RoamCandidate>
        class="min-w-40 flex-1"
        options={[...props.candidates]}
        optionValue={keyOf}
        optionTextValue={textOf}
        optionLabel={textOf}
        value={candidate() ?? null}
        defaultFilter={matches}
        onInputChange={setSearch}
        onChange={(option) => setChosen(option ? keyOf(option) : undefined)}
        itemComponent={(item) => (
          <ComboboxItem item={item.item}>{textOf(item.item.rawValue)}</ComboboxItem>
        )}
      >
        <ComboboxControl>
          <ComboboxInput class="min-w-0" aria-label={props.label} placeholder="Search people" />
        </ComboboxControl>
        <ComboboxContent>
          <Show when={!props.candidates.some((option) => matches(textOf(option), search()))}>
            <EmptyDescription role="status" class="m-3">
              No one matches.
            </EmptyDescription>
          </Show>
        </ComboboxContent>
      </Combobox>
      {props.children}
      <Button
        type="button"
        variant="secondary"
        disabled={props.disabled || !candidate()}
        onClick={add}
      >
        Add
      </Button>
    </div>
  )
}
