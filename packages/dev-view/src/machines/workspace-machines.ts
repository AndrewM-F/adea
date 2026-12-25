/*
 * Which machines a workspace uses (Settings › Workspaces › Machines). Machines are set up once,
 * under Settings › Machines; a workspace only turns the ones it does not want off. A machine that is
 * off in a workspace leaves that workspace's sidebar and its Add folder choices, and nothing about
 * the machine itself changes: its folders, sessions and pairing stay as they were.
 *
 * The choice is kept on this device, per workspace. Every machine is on until it is turned off,
 * so a machine added later shows up in every workspace. This computer is always on.
 */
import { browserStorage } from '@adea-ai/state/persisted-storage'
import { LOCAL_FOLDER_HOST_ID } from '@adea-ai/types/machine-host'
import { createSignal, flush } from 'solid-js'

/** Where this device keeps the machines each workspace turned off. */
export const workspaceMachinesStorageKey = 'adea:workspace-machines:v1'

type OffByWorkspace = Readonly<Record<string, readonly string[]>>

/** The stored record, with anything malformed dropped rather than trusted. */
export function normalizeWorkspaceMachines(stored: unknown): OffByWorkspace {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {}
  const result: Record<string, readonly string[]> = {}
  for (const [workspaceId, ids] of Object.entries(stored)) {
    if (!Array.isArray(ids)) continue
    const off = [
      ...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    ].filter((id) => id !== LOCAL_FOLDER_HOST_ID)
    if (off.length > 0) result[workspaceId] = off
  }
  return result
}

function read(storage: Storage | undefined): OffByWorkspace {
  try {
    const raw = storage?.getItem(workspaceMachinesStorageKey)
    return normalizeWorkspaceMachines(raw ? JSON.parse(raw) : undefined)
  } catch {
    return {}
  }
}

export function createWorkspaceMachines(storage: Storage | undefined = browserStorage()) {
  let saved = read(storage)
  const [off, setOff] = createSignal<OffByWorkspace>(saved)
  // Another window saves the whole record too: follow it, so neither writes over the other's.
  if (typeof window !== 'undefined' && storage !== undefined && storage === browserStorage()) {
    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== workspaceMachinesStorageKey) return
      saved = read(storage)
      setOff(saved)
      flush()
    })
  }
  const persist = (next: OffByWorkspace) => {
    if (storage) storage.setItem(workspaceMachinesStorageKey, JSON.stringify(next))
    saved = next
    setOff(next)
    flush()
  }
  /** Whether a workspace uses a machine. Reactive. */
  const uses = (workspaceId: string | undefined, ids: string | readonly string[]): boolean => {
    if (!workspaceId) return true
    const list = off()[workspaceId]
    if (!list) return true
    const all = typeof ids === 'string' ? [ids] : ids
    if (all.includes(LOCAL_FOLDER_HOST_ID)) return true
    return !all.some((id) => list.includes(id))
  }
  return {
    uses,
    /** The machines a workspace turned off. Reactive. */
    off: (workspaceId: string) => off()[workspaceId] ?? [],
    /**
     * Turns a machine on or off in a workspace. `ids` are every id the machine goes by (its routes'
     * ids too), so a machine reached two ways is one choice.
     */
    set(workspaceId: string, ids: string | readonly string[], use: boolean): void {
      const all = (typeof ids === 'string' ? [ids] : ids).filter(
        (id) => id !== LOCAL_FOLDER_HOST_ID
      )
      if (all.length === 0) return
      // As stored now: a sign-out deleted the last account's record, and another window may have
      // changed it, since this window read it.
      const base = storage ? read(storage) : saved
      const current = base[workspaceId] ?? []
      const nextList = use
        ? current.filter((id) => !all.includes(id))
        : [...new Set([...current, ...all])]
      const { [workspaceId]: _previous, ...rest } = base
      persist(nextList.length > 0 ? { ...rest, [workspaceId]: nextList } : rest)
    },
  }
}

/**
 * Every id a machine the sidebar lists can go by in the machine directory: an SSH machine by its
 * name, a directly paired or account machine by its own id and the id of its route.
 */
export function sidebarMachineIds(
  machine: Readonly<{ ssh: string } | { peer: string }>
): readonly string[] {
  if ('ssh' in machine) return [`ssh:${machine.ssh}`]
  const id = machine.peer
  if (id.startsWith('account:')) return [id, `device:${id.slice('account:'.length)}`]
  return [id, `direct:${id}`, `device:${id}`]
}

/** The one record the app shares. */
export const workspaceMachines = createWorkspaceMachines()
