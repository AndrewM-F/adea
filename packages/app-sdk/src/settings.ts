/**
 * App settings as data. An app lists its fields; the shell renders them as the app's page in
 * Settings (settings-page.tsx) and stores the values per workspace, so no app writes its own
 * settings form or storage.
 *
 * A `secret` field (an API key, a token) is different: its value goes to the OS credential store
 * through `host.secrets`, never into the settings values, and only the app's sidecar reads it
 * (`readAppSecret` in `@adea-ai/app-sdk/sidecar`). The view can set or clear it, not read it.
 */
import { TEXT_SETTING_MAX_LENGTH } from './setting-input'

type Base = Readonly<{ key: string; label: string; description?: string; help?: string }>

/** Where installed apps' values sit in the store Adea keeps for each app (its storage file). */
export const APP_SETTINGS_STORAGE_KEY = 'adea:settings'
/** `host.storage` keys are stored under this prefix, apart from Adea's own `adea:` records. */
export const APP_STORAGE_KEY_PREFIX = 'app:'

export type AppSecretSettingField = Base & Readonly<{ type: 'secret'; placeholder?: string }>

export type AppValueSettingField =
  | (Base & Readonly<{ type: 'switch'; default: boolean }>)
  | (Base &
      Readonly<{
        type: 'choice'
        default: string
        options: readonly Readonly<{ value: string; label: string }>[]
      }>)
  | (Base & Readonly<{ type: 'text'; default: string; placeholder?: string; maxLength?: number }>)
  | (Base &
      Readonly<{ type: 'number'; default: number; min?: number; max?: number; step?: number }>)

export type AppSettingField = AppValueSettingField | AppSecretSettingField

/** Fields that have a value in the settings record (every type but `secret`). */
export function valueSettingFields(
  fields: readonly AppSettingField[]
): readonly AppValueSettingField[] {
  return fields.filter((field): field is AppValueSettingField => field.type !== 'secret')
}

export type AppSettingValue = boolean | string | number
export type AppSettingValues = Readonly<Record<string, AppSettingValue>>

/** Every field at its default (secrets have none). */
export function settingDefaults(fields: readonly AppSettingField[]): AppSettingValues {
  return Object.freeze(
    Object.fromEntries(valueSettingFields(fields).map((field) => [field.key, field.default]))
  )
}

/**
 * A stored value if it is still valid for its field (a choice still offered, a number in range),
 * otherwise the default. Stored values outlive app updates, so they are always re-read this way.
 */
export function coerceSetting(field: AppValueSettingField, value: unknown): AppSettingValue {
  switch (field.type) {
    case 'switch':
      return typeof value === 'boolean' ? value : field.default
    case 'choice':
      return typeof value === 'string' && field.options.some((option) => option.value === value)
        ? value
        : field.default
    case 'text':
      return typeof value === 'string' &&
        value.length <= (field.maxLength ?? TEXT_SETTING_MAX_LENGTH)
        ? value
        : field.default
    case 'number':
      return typeof value === 'number' &&
        Number.isFinite(value) &&
        (field.min === undefined || value >= field.min) &&
        (field.max === undefined || value <= field.max)
        ? value
        : field.default
  }
}

/** Reads stored values over the defaults, dropping keys the app no longer has (and secrets). */
export function resolveSettings(
  fields: readonly AppSettingField[],
  stored: Readonly<Record<string, unknown>> | undefined
): AppSettingValues {
  return Object.freeze(
    Object.fromEntries(
      valueSettingFields(fields).map((field) => [
        field.key,
        coerceSetting(field, stored?.[field.key]),
      ])
    )
  )
}
