// The window's part of carrying signed-out work into the account at sign-in (the shell's
// `dev-runtime/carry-over.ts` moves the projects and sessions; docs/specs/desktop-auth.md). What is
// left here: the panes, drafts and notes this window keeps per workspace, and the projects' names,
// which live with the account's service.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import type { Scope } from '@adea-ai/types/dev-runtime'
import type { ProjectSummary } from '@adea-ai/types'
import { DEV_SCOPE_KEY_PREFIXES } from '@adea-ai/workspace-ui/account-storage'

import { invoke as bridgeInvoke } from './desktop-bridge'

type Carried = Readonly<{
  moves: readonly Readonly<{ from: Scope; to: Scope; ids: Readonly<Record<string, string>> }>[]
  projects: readonly Readonly<{
    projectId: string
    name: string
    iconKey: string
    sourceKind: 'none' | 'repository'
    accent: ProjectSummary['accent']
    archived: boolean
  }>[]
}>

type CarriedInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

type SettleCarriedInput = Readonly<{
  workspaceId: string
  client: () => Pick<AgentHqApiClient, 'createProject' | 'updateProject' | 'archiveProject'>
  invoke?: CarriedInvoke
  waitMs?: number
}>

type CarryStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>

type ScopeMoveValues = Readonly<{
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
}>

/** The workspace opens after this long either way; what is left goes on behind it. */
const WAIT_MS = 10_000

/** The last project and session shown per workspace (workspace-ui/account-storage). */
const LAST_SELECTION_KEY = 'adea.dev.last-selection.v1'

const ignoreFailure = () => undefined

/** The service answered, and asking again would get the same answer. */
const isFinal = (error: unknown) =>
  error instanceof ApiClientError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 401 &&
  error.status !== 408 &&
  error.status !== 429

function windowStorage(): CarryStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** A key listing that keeps what it collected before a listing error, like moveDevScopeStorage. */
function listStorageKeys(storage: CarryStorage): { keys: string[]; failed: boolean } {
  const keys: string[] = []
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null) keys.push(key)
    }
    return { keys, failed: false }
  } catch {
    return { keys, failed: true }
  }
}

function isScopeKey(key: string): boolean {
  for (let index = 0; index < DEV_SCOPE_KEY_PREFIXES.length; index += 1)
    if (key.startsWith(DEV_SCOPE_KEY_PREFIXES[index]!)) return true
  return false
}

/** A write-through value view that catches storage errors like the canonical helper's readers. */
function storageValues(storage: CarryStorage, keys?: Set<string>): ScopeMoveValues {
  const written = new Map<string, string>()
  let lastKey: string | undefined
  let lastValue: string | null = null
  return {
    get(key) {
      if (key === lastKey) return lastValue
      const cached = written.get(key)
      if (cached !== undefined) return cached
      let value: string | null
      try {
        value = storage.getItem(key)
      } catch {
        return null
      }
      lastKey = key
      lastValue = value
      return value
    },
    set(key, value) {
      try {
        storage.setItem(key, value)
      } catch {
        // Best effort: a refused write leaves the key for the next carry to retry.
        return
      }
      written.set(key, value)
      lastKey = key
      lastValue = value
      keys?.add(key)
    },
    remove(key) {
      try {
        storage.removeItem(key)
      } catch {
        // The copy is what counts; the old key is only left over.
        return
      }
      written.delete(key)
      if (key === lastKey) lastKey = undefined
      keys?.delete(key)
    },
  }
}

/**
 * Executes one workspace-scope move with the canonical semantics (workspace-ui/account-storage):
 * same keys, order, id and workspace replacements, selection rewrite, swallowed read/write errors
 * and best-effort removal. Absent replacement patterns skip replaceAll; all replacements still
 * apply in order, and callers share the listing and value cache across a carry's moves.
 */
function moveStoredScope(
  move: Carried['moves'][number],
  keys: readonly string[],
  values: ScopeMoveValues,
  keysAlreadyFiltered: boolean
): void {
  const ids = Object.entries(move.ids)
  const fromWorkspace = move.from.workspaceId
  const toWorkspace = move.to.workspaceId
  const rename = (text: string) => {
    let value = text
    for (let index = 0; index < ids.length; index += 1) {
      const [from, to] = ids[index]!
      if (value.includes(from)) value = value.replaceAll(from, to)
    }
    if (value.includes(fromWorkspace)) value = value.replaceAll(fromWorkspace, toWorkspace)
    return value
  }
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!
    if (!keysAlreadyFiltered && !key.includes(fromWorkspace)) continue
    if (!isScopeKey(key)) continue
    const value = values.get(key)
    const target = rename(key)
    if (value !== null && values.get(target) === null) values.set(target, rename(value))
    if (values.get(target) === null) continue
    values.remove(key)
  }
  try {
    const shown = JSON.parse(values.get(LAST_SELECTION_KEY) ?? '{}') as Record<string, unknown>
    const { [fromWorkspace]: last, ...others } = shown
    if (last === undefined) return
    delete others[toWorkspace]
    const next = {
      ...others,
      [toWorkspace]: JSON.parse(rename(JSON.stringify(last))),
    }
    values.set(LAST_SELECTION_KEY, JSON.stringify(next))
  } catch {
    // Not readable: the workspace opens on its first session.
  }
}

/** Moves this window's stored state for every carried scope. */
function applyCarriedMoves(moves: Carried['moves']): void {
  if (moves.length === 0) return
  let raw: CarryStorage | undefined
  let moveWith: ((move: Carried['moves'][number]) => void) | undefined
  for (let index = 0; index < moves.length; index += 1) {
    const move = moves[index]!
    const storage = windowStorage()
    if (!storage) {
      raw = undefined
      moveWith = undefined
      continue
    }
    if (storage !== raw) {
      raw = storage
      if (moves.length === 1) {
        const keys = listStorageKeys(storage).keys
        const values = storageValues(storage)
        moveWith = (onlyMove) => moveStoredScope(onlyMove, keys, values, false)
      } else {
        const initial = listStorageKeys(storage)
        const keys = new Set(initial.keys)
        const candidates: string[] = []
        const values = storageValues(storage, keys)
        let first = true
        moveWith = (eachMove) => {
          let listed: readonly string[]
          let filtered = false
          if (initial.failed) {
            listed = first ? initial.keys : listStorageKeys(storage).keys
            first = false
          } else {
            candidates.length = 0
            for (const key of keys)
              if (key.includes(eachMove.from.workspaceId)) candidates.push(key)
            listed = candidates
            filtered = true
          }
          moveStoredScope(eachMove, listed, values, filtered)
        }
      }
    }
    moveWith!(move)
  }
}

async function settleCarried(
  input: SettleCarriedInput,
  workspaceId: string,
  invoke: CarriedInvoke
): Promise<void> {
  const carried = await invoke<Carried>('desktop_identity_carried')
  if (!carried || (carried.moves.length === 0 && carried.projects.length === 0)) return
  applyCarriedMoves(carried.moves)
  const made: string[] = []
  const client = carried.projects.length > 0 ? input.client() : undefined
  // One at a time, so the sidebar keeps the order they had.
  for (let index = 0; index < carried.projects.length; index += 1) {
    const project = carried.projects[index]!
    const { projectId, name, iconKey, sourceKind, accent } = project
    try {
      const { project: created } = await client!.createProject(workspaceId, {
        id: projectId,
        name,
        iconKey,
        sourceKind,
      })
      if (accent && created.accent !== accent)
        await client!.updateProject(workspaceId, projectId, { accent })
      if (project.archived) await client!.archiveProject(workspaceId, projectId)
      made.push(projectId)
    } catch (error) {
      if (isFinal(error)) made.push(projectId)
    }
  }
  await invoke('desktop_identity_carried_settle', { workspaceId, projectIds: made })
}

/**
 * Finishes a carry for the workspace the shell just selected. Never throws and never holds the
 * workspace back for long: a project the service could not take now is asked for again the next
 * time the workspace opens.
 */
export async function settleCarriedProjects(input: SettleCarriedInput): Promise<void> {
  const { workspaceId, invoke = bridgeInvoke } = input
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    // An older shell carries nothing and does not know the command.
    settleCarried(input, workspaceId, invoke).catch(ignoreFailure),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, input.waitMs ?? WAIT_MS)
    }),
  ])
  clearTimeout(timer)
}
