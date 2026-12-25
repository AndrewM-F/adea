// An installed app's settings in this window. The desktop keeps one record per app and every ADEA
// window writes the whole record, so a write starts from what is stored now, never from what this
// window read when the app loaded: two windows changing different settings keep both changes.
import {
  resolveSettings,
  type AppSettingField,
  type AppSettingValue,
  type AppSettingValues,
} from '@adea-ai/app-sdk/settings'
import { createSignal, type Accessor } from 'solid-js'

export type InstalledAppSettingsStore = Readonly<{
  read(): Promise<Readonly<Record<string, unknown>> | undefined>
  write(values: Readonly<Record<string, unknown>>): Promise<void>
}>

export function createInstalledAppSettings(
  input: Readonly<{
    fields: readonly AppSettingField[]
    /** Absent where nothing keeps them (the web app): changes last until the window closes. */
    store?: InstalledAppSettingsStore
    /** A change was not kept; the value shown is the stored one again. */
    onFailure(): void
  }>
): Readonly<{
  settings: Accessor<AppSettingValues>
  setSetting(key: string, value: AppSettingValue): Promise<void>
}> {
  const { fields, store } = input
  let stored: Readonly<Record<string, unknown>> | undefined
  // Changes on their way to the store, over what it holds, so the view shows them at once.
  let pending: readonly Readonly<{ key: string; value: AppSettingValue }>[] = []
  const [settings, setSettings] = createSignal(resolveSettings(fields, undefined))
  const show = () =>
    setSettings(
      resolveSettings(fields, {
        ...stored,
        ...Object.fromEntries(pending.map(({ key, value }) => [key, value])),
      })
    )
  const read = async () => {
    stored = await store?.read()
  }
  let work: Promise<void> =
    fields.length > 0
      ? read().then(
          () => void show(),
          () => undefined
        )
      : Promise.resolve()
  return {
    settings,
    setSetting(key, value) {
      const change = { key, value }
      pending = [...pending, change]
      show()
      work = work.then(async () => {
        let kept = true
        try {
          await read()
          const known = resolveSettings(fields, { ...stored, [key]: value })
          // What another version of the app stored stays: a setting this one lacks, or a value.
          const next = { ...known, ...stored, [key]: known[key]! }
          await store?.write(next)
          stored = next
        } catch {
          kept = false
        }
        if (!store) stored = { ...stored, [key]: value }
        pending = pending.filter((each) => each !== change)
        show()
        if (!kept) input.onFailure()
      })
      return work
    },
  }
}
