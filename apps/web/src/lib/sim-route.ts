import type { SimNavigateTarget } from '@adea-ai/spatial/sim-bridge'
import { parseSimCharacterValue } from '@adea-ai/spatial/sim-bridge/character'

type RouteWindow = Pick<Window, 'location' | 'history' | 'dispatchEvent'> &
  Partial<Pick<Window, 'localStorage'>>
export type SimSaveIdentity = Readonly<{
  signal: AbortSignal
  workspaceId: string
  surface: string
  bridgeId: string
  attempt: number
}>

const SAVED_CHARACTER_PREFIX = 'adea:sim-character:v1:'

/** The character last saved in a workspace on this device, or none. */
export function savedSimCharacter(
  storage: Pick<Storage, 'getItem'> | undefined,
  workspaceId: string | undefined
): string | undefined {
  if (!workspaceId) return undefined
  try {
    return (
      parseSimCharacterValue(storage?.getItem(SAVED_CHARACTER_PREFIX + workspaceId)) ?? undefined
    )
  } catch {
    return undefined
  }
}

/**
 * The parent URL is the open selection, including across reloads. The workspace's own copy brings
 * it back after a restart, and keeps it out of other workspaces.
 */
export function commitSimCharacter(
  win: RouteWindow,
  character: string,
  request: SimSaveIdentity,
  current: { workspaceId: string; surface: string; bridgeId?: string }
): boolean {
  if (
    request.signal.aborted ||
    request.workspaceId !== current.workspaceId ||
    request.surface !== 'character-designer' ||
    request.surface !== current.surface ||
    request.bridgeId !== current.bridgeId ||
    !Number.isSafeInteger(request.attempt) ||
    request.attempt < 1 ||
    parseSimCharacterValue(character) === null
  )
    return false
  const url = new URL(win.location.href)
  url.searchParams.set('character', character)
  // No await separates the cancellation/identity check and the canonical write.
  // Notify the router too, so a later search patch cannot restore its old value.
  win.history.replaceState(win.history.state, '', url)
  win.dispatchEvent(new Event('popstate'))
  try {
    win.localStorage?.setItem(SAVED_CHARACTER_PREFIX + request.workspaceId, character)
  } catch {
    // Without storage the character lasts as long as the address does.
  }
  return new URL(win.location.href).searchParams.get('character') === character
}

/**
 * Takes the open character out of the address, for a switch to another workspace. Written at once,
 * not through the router: the next workspace's shell writes the address too, and would put it back.
 */
export function clearSimCharacter(win: RouteWindow): void {
  const url = new URL(win.location.href)
  if (!url.searchParams.has('character')) return
  url.searchParams.delete('character')
  win.history.replaceState(win.history.state, '', url)
  win.dispatchEvent(new Event('popstate'))
}

export function navigateSimDesigner(win: RouteWindow, target: SimNavigateTarget): void {
  const url = new URL(win.location.href)
  url.searchParams.set('view', 'virtual')
  url.searchParams.delete('app')
  url.searchParams.delete('roomDesigner')
  url.searchParams.delete('characterDesigner')
  url.searchParams.set(target === 'room-designer' ? 'roomDesigner' : 'characterDesigner', '1')
  win.history.replaceState(win.history.state, '', url)
  win.dispatchEvent(new Event('popstate'))
}
