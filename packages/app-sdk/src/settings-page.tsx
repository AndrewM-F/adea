/**
 * The page the shell shows for an app in Settings, drawn from the app's `settings` fields. Apps
 * never build settings forms; this keeps every app's settings the same shape as Adea's own.
 */
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, type Accessor } from 'solid-js'

import type { AppSettingField, AppSettingValue, AppSettingValues } from './settings'

export type AppSettingsSectionProps = Readonly<{
  title: string
  fields: readonly AppSettingField[]
  values: Accessor<AppSettingValues>
  onChange(key: string, value: AppSettingValue): void
}>

export function AppSettingsSection(props: AppSettingsSectionProps) {
  return (
    <SettingsSection title={props.title}>
      <For each={props.fields}>
        {(field) => (
          <SettingsRow label={field.label} description={field.description} help={field.help}>
            <SettingControl field={field} values={props.values} onChange={props.onChange} />
          </SettingsRow>
        )}
      </For>
    </SettingsSection>
  )
}

function SettingControl(
  props: Readonly<{
    field: AppSettingField
    values: Accessor<AppSettingValues>
    onChange(key: string, value: AppSettingValue): void
  }>
) {
  const field = props.field
  const value = () => props.values()[field.key]
  if (field.type === 'switch')
    return (
      <Switch
        checked={value() === true}
        onChange={(checked) => props.onChange(field.key, checked)}
      />
    )
  if (field.type === 'choice')
    return (
      <NativeSelect
        aria-label={field.label}
        value={String(value())}
        onChange={(event) => props.onChange(field.key, event.currentTarget.value)}
        options={field.options.map((option) => ({ value: option.value, label: option.label }))}
      />
    )
  return (
    <Input
      aria-label={field.label}
      type={field.type === 'number' ? 'number' : 'text'}
      value={String(value() ?? '')}
      onChange={(event) => {
        const raw = event.currentTarget.value
        props.onChange(field.key, field.type === 'number' ? Number(raw) : raw)
      }}
    />
  )
}
