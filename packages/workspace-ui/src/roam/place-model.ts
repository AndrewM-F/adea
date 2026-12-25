import { RoamError } from '@adea-ai/types/roam/core'
import type {
  RoamModelChoice,
  RoamMovePreview,
  RoamPlace,
  RoamPlaceSetting,
  RoamSettingOrigin,
  RoamToolSetName,
} from '@adea-ai/types/roam/places'

const ROOT = 'pi.things.pi'
const SESSION = 'pi.sessions.session'

export const isRoamChat = (place: Readonly<{ kind: string }>) => place.kind === SESSION
export const isRoamRoot = (place: Readonly<{ kind: string }>) => place.kind === ROOT

export const roamPlaceName = (place: Readonly<{ name: string; kind: string }>) =>
  isRoamRoot(place) ? 'All projects' : place.name

/** A place with the places it is in, outermost first. The top place is left out below itself. */
export function roamPlacePath(place: RoamPlace, places: readonly RoamPlace[]): string {
  const byId = new Map(places.map((each) => [each.id, each]))
  const names = [roamPlaceName(place)]
  const seen = new Set([place.id])
  let above = place.parent === null ? undefined : byId.get(place.parent)
  while (above && !seen.has(above.id)) {
    seen.add(above.id)
    if (!isRoamRoot(above)) names.unshift(above.name)
    above = above.parent === null ? undefined : byId.get(above.parent)
  }
  return names.join(' / ')
}

/** Every place, each followed by the ones inside it. */
export function roamPlaceOptions(places: readonly RoamPlace[]) {
  return places
    .map((place) => ({ value: place.id, label: roamPlacePath(place, places), place }))
    .toSorted(
      (left, right) =>
        Number(isRoamRoot(right.place)) - Number(isRoamRoot(left.place)) ||
        left.label.localeCompare(right.label)
    )
    .map(({ value, label }) => ({ value, label }))
}

/** Where a place may go: somewhere the person can edit, outside itself and not where it already is. */
export function roamMoveTargets(place: string, places: readonly RoamPlace[]): RoamPlace[] {
  const inside = new Set([place])
  for (let size = 0; size !== inside.size;) {
    size = inside.size
    for (const each of places)
      if (each.parent !== null && inside.has(each.parent)) inside.add(each.id)
  }
  const parent = places.find((each) => each.id === place)?.parent
  return places.filter(
    (each) =>
      !inside.has(each.id) &&
      each.id !== parent &&
      !isRoamChat(each) &&
      (each.role === 'editor' || each.role === 'admin')
  )
}

const THINKING: Readonly<Record<RoamModelChoice['thinking'], string>> = {
  off: 'no thinking',
  minimal: 'minimal thinking',
  low: 'low thinking',
  medium: 'medium thinking',
  high: 'high thinking',
  xhigh: 'extra high thinking',
  max: 'maximum thinking',
}
export const roamModelText = (model: RoamModelChoice | null) =>
  model ? `${model.provider} ${model.model}, ${THINKING[model.thinking]}` : 'Chosen in each chat'

export const roamToolSetText: Readonly<Record<RoamToolSetName, string>> = {
  coding: 'Coding tools',
  context: 'Context tools',
  subagents: 'Subagents',
}
const TOOLS: Readonly<Record<string, string>> = {
  read: 'Read files',
  write: 'Write files',
  edit: 'Edit files',
  bash: 'Run commands',
  search: 'Search chats',
  handoff: 'Hand off to a new chat',
  subagents: 'Start subagents',
  manage: 'Change these tools',
}
export const roamToolText = (set: RoamToolSetName, tool: string) =>
  set === 'context' && tool === 'read' ? 'Read chats' : (TOOLS[tool] ?? tool)

/** Kinds with a section of their own on the page. */
const OWN_SECTION = new Set([
  'pi.sessions.defaults',
  'pi.tools.coding',
  'pi.context.tools',
  'pi.subagents.tools',
])
/** The rest of a place's settings, without the ones a nearer setting has taken the place of. */
export const otherRoamSettings = (settings: readonly RoamPlaceSetting[]) =>
  settings.filter((setting) => !OWN_SECTION.has(setting.kind) && setting.state !== 'replaced')

/** Where a setting that is not this place's own comes from. */
export function roamOriginText(from: RoamSettingOrigin, places: readonly RoamPlace[]): string {
  if (!from) return 'From a place above'
  const place = places.find((each) => each.id === from.id)
  return place && isRoamRoot(place) ? 'From all projects' : `From ${from.name}`
}

const count = (many: number, one: string, more: string) => `${many} ${many === 1 ? one : more}`
const listed = (names: readonly string[], others: number, one: string, more: string) => {
  const shown = names.filter((name) => name !== '').slice(0, 4)
  const rest = names.length - shown.length + others
  if (shown.length === 0) return count(rest, one, more)
  return rest === 0 ? shown.join(', ') : `${shown.join(', ')} and ${count(rest, one, more)}`
}

/** What a move changes, one line each; none when it changes nothing but the place itself. */
export function roamMoveConsequences(preview: RoamMovePreview): string[] {
  const lines: string[] = []
  if (preview.settings.length + preview.otherSettings > 0)
    lines.push(
      `Stops using ${listed(preview.settings, preview.otherSettings, 'other setting', 'other settings')}.`
    )
  if (preview.people.length + preview.otherPeople > 0)
    lines.push(
      `No longer shared with ${listed(preview.people, preview.otherPeople, 'other person', 'other people')}.`
    )
  if (preview.sessionsAffected > 0)
    lines.push(`Changes what ${count(preview.sessionsAffected, 'chat', 'chats')} can use.`)
  return lines
}

/** Why a change did not happen, in the person's words. */
export function roamRefusalText(error: unknown): string {
  const { code, reason } = error instanceof RoamError ? error : { code: 'failed', reason: '' }
  if (reason === 'setByFile') return 'A file sets this. Change it there.'
  if (reason === 'setAbove') return 'This is set above. Change it there.'
  if (reason === 'manageStaysOff')
    return 'Agents can’t be allowed to change these tools again here.'
  // Moving or restoring a project can let its agents go on, so it waits for the same things a run does.
  if (reason === 'workspace_spend_unavailable')
    return 'This workspace pays for its chats, so projects can’t be moved or restored here.'
  if (reason === 'spend_limit_reached')
    return 'Your spending limit is reached. Raise it in Settings to move or restore projects.'
  // For a moment after connecting, and always for somebody who is not an owner of this Roam.
  if (reason === 'spend_not_counted')
    return 'What was spent isn’t known here, so projects can’t be moved or restored now.'
  switch (code) {
    case 'forbidden':
      return 'You don’t have permission to change this.'
    case 'not_found':
      return 'You can’t change this any more.'
    case 'conflict':
    case 'stale':
      return 'This just changed. Check it and try again.'
    case 'refused':
    case 'invalid':
      return 'That change isn’t allowed here.'
    case 'unavailable':
      // The change may have arrived: what is on screen follows Roam, so it says which.
      return 'Lost the connection. Check whether the change was saved.'
    case 'off':
      return 'Roam is not in use here.'
    default:
      return 'Couldn’t save the change. Try again.'
  }
}
