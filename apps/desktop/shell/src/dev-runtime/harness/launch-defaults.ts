// Device-wide harness launch defaults (Settings › Harnesses › Launch defaults): what every agent
// launch on this device adds without the person typing it. Skip permission prompts (off unless
// turned on), fullscreen TUI (on unless turned off), and extra flags per harness family.
//
// Like the device default harness (device-default.ts) the record is not scope-filtered: the data
// directory already belongs to this device, and a family is the same in every workspace.
import { join } from 'node:path'

import { createDurableJsonStore } from '../host-store'
import {
  DEFAULT_HARNESS_LAUNCH_PREFERENCES,
  parseHarnessExtraFlags,
  type HarnessLaunchPreferences,
} from './launch-options'

const LAUNCH_DEFAULTS_STORE_FILE = join('dev-runtime', 'harness', 'launch-defaults.json')

/** One family's extra flags as the person typed them, kept so Settings shows their own text. */
type HarnessExtraFlagsRecord = Readonly<{ family: string; flags: string }>

type LaunchDefaultsRecord = Readonly<{
  skipPermissions: boolean
  fullscreen: boolean
  extraFlags: readonly HarnessExtraFlagsRecord[]
  version: number
}>

type HarnessLaunchDefaultsState = LaunchDefaultsRecord

type HarnessLaunchDefaultsPatch = Readonly<{
  skipPermissions?: boolean
  fullscreen?: boolean
  /** One family's extra flags; empty text clears them. */
  extraFlags?: HarnessExtraFlagsRecord
}>

export type HarnessLaunchDefaultsAuthority = Readonly<{
  read(): HarnessLaunchDefaultsState
  /** The preferences a launch applies, with every family's flags already split into words. */
  preferences(): HarnessLaunchPreferences
  write(patch: HarnessLaunchDefaultsPatch): HarnessLaunchDefaultsState
}>

/** The most families with extra flags one device keeps. */
const MAX_EXTRA_FLAG_FAMILIES = 64

export function createHarnessLaunchDefaultsAuthority(input: {
  dataDir: string
}): HarnessLaunchDefaultsAuthority {
  const store = createDurableJsonStore<LaunchDefaultsRecord>({
    file: join(input.dataDir, LAUNCH_DEFAULTS_STORE_FILE),
    schemaVersion: 1,
    label: 'harness launch defaults',
    memoizeParsed: true,
  })

  function read(): HarnessLaunchDefaultsState {
    const record = store.load().records[0]
    return record
      ? {
          skipPermissions: record.skipPermissions === true,
          fullscreen: record.fullscreen !== false,
          extraFlags: Array.isArray(record.extraFlags) ? record.extraFlags : [],
          version: record.version,
        }
      : {
          skipPermissions: DEFAULT_HARNESS_LAUNCH_PREFERENCES.skipPermissions,
          fullscreen: DEFAULT_HARNESS_LAUNCH_PREFERENCES.fullscreen,
          extraFlags: [],
          version: 0,
        }
  }

  return {
    read,
    preferences() {
      const state = read()
      const extraFlags: Record<string, readonly string[]> = {}
      for (const entry of state.extraFlags) {
        // A record that no longer parses (edited by hand) adds nothing rather than a guess.
        const words = parseHarnessExtraFlags(entry.flags)
        if (words && words.length > 0) extraFlags[entry.family] = words
      }
      return { skipPermissions: state.skipPermissions, fullscreen: state.fullscreen, extraFlags }
    },
    write(patch) {
      const current = read()
      let extraFlags = current.extraFlags
      if (patch.extraFlags) {
        const { family, flags } = patch.extraFlags
        const others = extraFlags.filter((entry) => entry.family !== family)
        const text = flags.trim()
        extraFlags = text === '' ? others : [...others, { family, flags: text }]
        extraFlags = extraFlags
          .toSorted((a, b) => a.family.localeCompare(b.family))
          .slice(0, MAX_EXTRA_FLAG_FAMILIES)
      }
      const next: LaunchDefaultsRecord = {
        skipPermissions: patch.skipPermissions ?? current.skipPermissions,
        fullscreen: patch.fullscreen ?? current.fullscreen,
        extraFlags,
        version: current.version + 1,
      }
      store.save([next])
      return next
    },
  }
}
