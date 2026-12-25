/**
 * The page the shell shows for an app in Settings, drawn from the app's `settings` fields. Apps
 * never build settings forms; this keeps every app's settings the same shape as Adea's own.
 *
 * A `secret` field is a masked input that saves to `host.secrets` (the OS credential store): it
 * shows whether a value is saved, never the value. `onSecretChange` runs after a save or clear;
 * an app whose sidecar reads the secret restarts it there.
 */
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { createSignal, For, Show, type Accessor } from 'solid-js'

import { useAppHost, type AppSecrets } from './host'
import { numberInRange, TEXT_SETTING_MAX_LENGTH } from './setting-input'
import type {
  AppSecretSettingField,
  AppSettingField,
  AppSettingValue,
  AppSettingValues,
  AppValueSettingField,
} from './settings'

export type AppSettingsSectionProps = Readonly<{
  title: string
  fields: readonly AppSettingField[]
  values: Accessor<AppSettingValues>
  onChange(key: string, value: AppSettingValue): void
  /** Where `secret` fields are kept; the app host's `secrets` by default. */
  secrets?: AppSecrets
  /** After a secret was saved or cleared, e.g. to restart the sidecar that reads it. */
  onSecretChange?(key: string): void
}>

export function AppSettingsSection(props: AppSettingsSectionProps) {
  return (
    <SettingsSection title={props.title}>
      <For each={props.fields}>
        {(field) => (
          <SettingsRow label={field.label} description={field.description} help={field.help}>
            {field.type === 'secret' ? (
              <SecretControl
                field={field}
                secrets={props.secrets}
                onSecretChange={props.onSecretChange}
              />
            ) : (
              <SettingControl field={field} values={props.values} onChange={props.onChange} />
            )}
          </SettingsRow>
        )}
      </For>
    </SettingsSection>
  )
}

/** Why the desktop shell refused a secret, for a person; it answers in codes. */
const SECRET_REFUSALS: Readonly<Record<string, string>> = {
  secret_store_unavailable: "this computer's password store isn't available",
  secret_value_too_large: 'it is too long',
  secret_value_invalid: "it has a character that can't be saved",
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return SECRET_REFUSALS[message] ?? message
}

function SecretControl(
  props: Readonly<{
    field: AppSecretSettingField
    secrets?: AppSecrets
    onSecretChange?(key: string): void
  }>
) {
  const field = props.field
  const secrets = props.secrets ?? useAppHost().secrets
  const [saved, setSaved] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  // A failed save is a toast, never a line under the row; a retry replaces it rather than stacking.
  let failureToast: number | undefined
  const clearFailure = () => {
    if (failureToast !== undefined) toast.dismiss(failureToast)
    failureToast = undefined
  }
  void secrets.keys().then(
    (keys) => setSaved(keys.includes(field.key)),
    () => undefined
  )
  let row: HTMLDivElement | undefined
  let input: HTMLInputElement | undefined
  const run = async (change: () => Promise<void>, nowSaved: boolean) => {
    if (busy()) return
    setBusy(true)
    clearFailure()
    try {
      await change()
      // The pressed button goes away with the draft or the saved value: its focus goes to the field.
      if (row?.contains(document.activeElement)) input?.focus()
      setSaved(nowSaved)
      setDraft('')
      props.onSecretChange?.(field.key)
    } catch (error) {
      failureToast = toast.error(`Not saved: ${errorText(error)}`, {
        persistent: false,
        duration: 7000,
      })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="flex flex-col items-end gap-1">
      <div ref={(element) => (row = element)} class="flex items-center gap-2">
        <Input
          ref={(element: HTMLInputElement) => (input = element)}
          aria-label={field.label}
          type="password"
          autocomplete="off"
          placeholder={saved() ? 'Saved' : (field.placeholder ?? 'Not set')}
          value={draft()}
          onInput={(event) => setDraft(event.currentTarget.value)}
        />
        <Button
          size="sm"
          variant="secondary"
          aria-label={`Save ${field.label}`}
          disabled={draft() === ''}
          aria-disabled={busy() ? 'true' : undefined}
          onClick={() => void run(() => secrets.set(field.key, draft()), true)}
        >
          Save
        </Button>
        <Show when={saved()}>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Clear ${field.label}`}
            aria-disabled={busy() ? 'true' : undefined}
            onClick={() => void run(() => secrets.delete(field.key), false)}
          >
            Clear
          </Button>
        </Show>
      </div>
    </div>
  )
}

function SettingControl(
  props: Readonly<{
    field: AppValueSettingField
    values: Accessor<AppSettingValues>
    onChange(key: string, value: AppSettingValue): void
  }>
) {
  const field = props.field
  const value = () => props.values()[field.key]
  if (field.type === 'switch')
    return (
      <Switch
        aria-label={field.label}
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
  if (field.type === 'text')
    return (
      <Input
        aria-label={field.label}
        type="text"
        placeholder={field.placeholder}
        maxlength={field.maxLength ?? TEXT_SETTING_MAX_LENGTH}
        value={String(value() ?? '')}
        onChange={(event) => props.onChange(field.key, event.currentTarget.value)}
      />
    )
  return (
    <Input
      aria-label={field.label}
      type="number"
      min={field.min}
      max={field.max}
      step={field.step ?? 'any'}
      value={String(value() ?? '')}
      onChange={(event) => {
        const next = numberInRange(field, event.currentTarget.value)
        if (next !== undefined) props.onChange(field.key, next)
        // What was typed may not be what is kept (empty, or past the range): show what is.
        event.currentTarget.value = String(next ?? value() ?? '')
      }}
    />
  )
}
