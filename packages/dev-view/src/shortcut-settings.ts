/**
 * The parts of the shortcut registry only Settings > Keyboard shortcuts, the Help Center and
 * settings search read: changing, resetting and turning off a shortcut, the rows they list, and
 * the conflicts they point out. They live apart from `./shortcuts` so the workspace shell, which
 * loads the registry at startup to match keys, does not carry them or the list of chords the
 * operating system takes first (`./system-shortcuts`). They share the registry's one state.
 */
import { systemShortcutOwner } from './system-shortcuts'
import {
  chordProblem,
  defaultFor,
  effectiveShortcuts,
  hasModifier,
  loadLatest,
  membersOf,
  normalizeChord,
  overlap,
  persist,
  sameChord,
  shortcutPlatform,
  sharedState,
  type Chord,
  type ChordInput,
  type ShortcutEntry,
  type ShortcutScope,
} from './shortcuts'

// Looked up on each call, not captured: a test that reloads the registry (a fresh copy, as after a
// reload) replaces the shared state, and these functions must act on the one the handlers use.

export function isShortcutOff(id: string): boolean {
  const members = membersOf(id)
  return (
    members.length > 0 &&
    members.every((member) => effectiveShortcuts().find((e) => e.id === member.id)?.chord === null)
  )
}

export type RebindResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>

// With Shift held a digit reports its symbol; a group member keeps its own key either way.
const isDigit = (key: string) => /^\d$/.test(key)

/**
 * Moves one shortcut, or a group's shortcuts, to new keys; `null` turns it off. Refused when the
 * keys are unusable, the id names no shortcut, or another shortcut that can be active in the same
 * place already uses them; the refusal names what to do. A group takes the chord's modifiers and
 * each member keeps its own key.
 */
export function setShortcutChord(id: string, input: ChordInput | null): RebindResult {
  loadLatest()
  const members = membersOf(id)
  if (members.length === 0) return { ok: false, reason: 'That shortcut cannot be changed.' }
  if (input === null) {
    for (const member of members) {
      delete sharedState().unread[member.id]
      if (defaultFor(member, shortcutPlatform()) === null) sharedState().overrides.delete(member.id)
      else sharedState().overrides.set(member.id, null)
    }
    persist()
    return { ok: true }
  }
  if (typeof input.key !== 'string' || input.key.length === 0)
    return { ok: false, reason: 'That key cannot be used in a shortcut.' }
  const chord = normalizeChord(input)
  const group = members.length > 1 || members[0]!.id !== id
  const next = members.map((definition) => {
    const own = defaultFor(definition, shortcutPlatform())
    const key = group ? (own?.key ?? chord.key) : chord.key
    return { definition, chord: { ...chord, key } as Chord }
  })
  const ids = new Set(members.map((entry) => entry.id))
  for (const { definition, chord: moved } of next) {
    const problem = chordProblem(moved, definition)
    if (problem) return { ok: false, reason: problem }
    if (group && isDigit(moved.key) && !hasModifier({ ...moved, shift: false }))
      return { ok: false, reason: 'Hold Ctrl, Alt or ⌘ with the numbers.' }
    const clash = effectiveShortcuts().find(
      (other) => !ids.has(other.id) && sameChord(other.chord, moved) && overlap(other, definition)
    )
    if (clash) return { ok: false, reason: `Already used by “${clash.label}”.` }
  }
  for (const { definition, chord: moved } of next) {
    delete sharedState().unread[definition.id]
    if (sameChord(defaultFor(definition, shortcutPlatform()), moved))
      sharedState().overrides.delete(definition.id)
    else sharedState().overrides.set(definition.id, moved)
  }
  persist()
  return { ok: true }
}

/** Puts one shortcut (or a group's) back to its default, or every shortcut when no id is given. */
export function resetShortcuts(id?: string): void {
  loadLatest()
  if (id === undefined) {
    sharedState().overrides = new Map()
    sharedState().unread = {}
  } else
    for (const entry of membersOf(id)) {
      sharedState().overrides.delete(entry.id)
      delete sharedState().unread[entry.id]
    }
  persist()
}

export const shortcutScopeLabels: Readonly<Record<ShortcutScope, string>> = {
  app: 'Everywhere',
  agent: 'Agent view',
  dev: 'Dev view',
  focus: 'Lists and panels',
}

export function setShortcutRecording(recording: boolean): void {
  sharedState().recording = recording
}

/** Pairs of shortcuts that share keys and can both be active at once. */
export function shortcutConflicts(
  entries: readonly ShortcutEntry[] = effectiveShortcuts()
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>()
  for (const a of entries) {
    for (const b of entries) {
      if (a.id === b.id || a.chord === null) continue
      if (sameChord(a.chord, b.chord) && overlap(a, b))
        found.set(a.id, [...(found.get(a.id) ?? []), b.id])
    }
  }
  return found
}

/**
 * What on this platform takes a shortcut's keys before Adea can see them (the OS or a common
 * desktop), as a sentence, or undefined. For a row that stands for a group, the first member that
 * collides is named.
 */
export function shortcutSystemConflict(id: string): string | undefined {
  for (const member of membersOf(id)) {
    const chord = effectiveShortcuts().find((entry) => entry.id === member.id)?.chord
    if (!chord) continue
    const owner = systemShortcutOwner(chord, shortcutPlatform())
    if (owner) return owner
  }
  return undefined
}
