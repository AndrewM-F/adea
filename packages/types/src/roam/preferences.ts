// What Pi Roam keeps for a person rather than for a device: their preferences, pinned chats and read
// marks. The shapes match the bridge's `preferences` operations.
import type { RoamUnavailable } from './places'

export type RoamPreferenceName = 'theme' | 'language' | 'detail' | 'shortcuts'
export type RoamPreferences = Readonly<{
  kind: 'preferences'
  person: string
  /** Null: this Roam has no such preference. A write names the version its value was read at. */
  values: Readonly<Record<RoamPreferenceName, Readonly<{ version: number; value: unknown }> | null>>
}>
export type RoamPins = Readonly<{
  kind: 'pins'
  person: string
  /** There are more pins than are listed. */
  more: boolean
  sessions: readonly Readonly<{ id: string; name: string; touchedAt: number; attention: string }>[]
}>

export interface RoamPreferenceOps {
  'preferences.watch': {
    mode: 'watch'
    input: Record<string, never>
    event: RoamPreferences | RoamUnavailable
  }
  'preferences.set': {
    mode: 'call'
    /** Shortcuts change one by one, through `commands.setKeys`. */
    input: { name: Exclude<RoamPreferenceName, 'shortcuts'>; version: number; value: unknown }
    output: unknown
  }
  'preferences.pins': {
    mode: 'watch'
    input: Record<string, never>
    event: RoamPins | RoamUnavailable
  }
  'preferences.pin': {
    mode: 'call'
    input: { session: string; pinned: boolean }
    output: unknown
  }
  /** A read mark only rises: an older time changes nothing. */
  'preferences.markRead': { mode: 'call'; input: { session: string; at: number }; output: unknown }
}
