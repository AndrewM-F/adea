/**
 * App settings as data. An app lists its fields; the shell renders them as the app's page in
 * Settings (settings-page.tsx) and stores the values per workspace, so no app writes its own
 * settings form or storage.
 */
type Base = Readonly<{ key: string; label: string; description?: string; help?: string }>

export type AppSettingField =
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

export type AppSettingValue = boolean | string | number
export type AppSettingValues = Readonly<Record<string, AppSettingValue>>

/** Every field at its default. */
export function settingDefaults(fields: readonly AppSettingField[]): AppSettingValues {
  return Object.freeze(Object.fromEntries(fields.map((field) => [field.key, field.default])))
}

/**
 * A stored value if it is still valid for its field (a choice still offered, a number in range),
 * otherwise the default. Stored values outlive app updates, so they are always re-read this way.
 */
export function coerceSetting(field: AppSettingField, value: unknown): AppSettingValue {
  switch (field.type) {
    case 'switch':
      return typeof value === 'boolean' ? value : field.default
    case 'choice':
      return typeof value === 'string' && field.options.some((option) => option.value === value)
        ? value
        : field.default
    case 'text':
      return typeof value === 'string' && value.length <= (field.maxLength ?? 2000)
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

/** Reads stored values over the defaults, dropping keys the app no longer has. */
export function resolveSettings(
  fields: readonly AppSettingField[],
  stored: Readonly<Record<string, unknown>> | undefined
): AppSettingValues {
  return Object.freeze(
    Object.fromEntries(
      fields.map((field) => [field.key, coerceSetting(field, stored?.[field.key])])
    )
  )
}
