import { FormField } from '@adea-ai/ui/components/ui/field'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'

export type TaskSelectOption = Readonly<{ value: string; label: string }>

/** One labelled choice in the Tasks sheets. A long list gets the select's own search. */
export function TaskSelect(props: {
  label: string
  options: readonly TaskSelectOption[]
  value: string
  onChange: (value: string) => void
}) {
  return (
    <FormField label={props.label}>
      <Select<TaskSelectOption>
        options={props.options}
        value={props.options.find((option) => option.value === props.value) ?? null}
        onChange={(option) => option && props.onChange(option.value)}
        optionValue="value"
        optionTextValue="label"
        itemComponent={(item) => (
          <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
        )}
      >
        <SelectTrigger class="min-h-11 w-full" aria-label={props.label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent />
      </Select>
    </FormField>
  )
}
