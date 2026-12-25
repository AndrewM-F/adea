import type { RoamCandidate } from '@adea-ai/types/roam/people'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
} from '@adea-ai/ui/components/ui/combobox'
import type { JSX } from '@solidjs/web'
import { createSignal } from 'solid-js'

const keyOf = (candidate: RoamCandidate) => `${candidate.kind}/${candidate.id}`
const textOf = (candidate: RoamCandidate) =>
  candidate.kind === 'group' ? `${candidate.name} (group)` : candidate.name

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
  const candidate = () => props.candidates.find((option) => keyOf(option) === chosen())
  const add = () => {
    const who = candidate()
    if (who)
      void props.onAdd(who).then((added) => {
        if (added) setChosen(undefined)
      })
  }
  return (
    <div class="flex w-full flex-wrap items-center gap-2">
      <Combobox<RoamCandidate>
        options={[...props.candidates]}
        optionValue={keyOf}
        optionTextValue={textOf}
        optionLabel={textOf}
        value={candidate() ?? null}
        onChange={(option) => setChosen(option ? keyOf(option) : undefined)}
        itemComponent={(item) => (
          <ComboboxItem item={item.item}>{textOf(item.item.rawValue)}</ComboboxItem>
        )}
      >
        <ComboboxControl class="min-w-40 flex-1">
          <ComboboxInput aria-label={props.label} placeholder="Search people" />
        </ComboboxControl>
        <ComboboxContent />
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
