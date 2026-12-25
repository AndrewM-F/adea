// The window's view of one installed app's background processes (sidecars): one per project, or one
// for the app. The shell runs them and says what runs; this keeps the last answer for the app's
// views to read, and asks again when that answer can no longer be true.
import {
  AppHostError,
  fetchFromSidecar,
  type AppHost,
  type AppSidecarState,
} from '@adea-ai/app-sdk/host'
import { createSignal, type Accessor } from 'solid-js'

type SidecarStart = (project?: string) => Promise<AppSidecarState>

const UNAVAILABLE: AppSidecarState = { status: 'unavailable' }
const START_FAILED: AppSidecarState = { status: 'failed', message: 'start_failed' }

export type InstalledAppSidecars = Pick<AppHost, 'sidecar' | 'restartSidecar' | 'sidecarFetch'> &
  Readonly<{
    /**
     * Asks the shell again for the sidecar the app's views read: one that failed or exited starts
     * again. The window calls it when the app comes on screen.
     */
    refresh(): void
  }>

export function createInstalledAppSidecars(
  input: Readonly<{
    /** Starts, or says how it is, the sidecar of a project; undefined where there are none. */
    start?: SidecarStart
    restart?: SidecarStart
    /** The open project's id, which a view that names no scope reads. */
    project: Accessor<string | undefined>
  }>
): InstalledAppSidecars {
  type Entry = {
    state: Accessor<AppSidecarState>
    set(state: AppSidecarState): void
    /** The last question asked; an answer to an earlier one is dropped. */
    asked: number
  }
  const entries = new Map<string, Entry>()
  const ask = async (key: string, entry: Entry, send: SidecarStart): Promise<AppSidecarState> => {
    const asked = ++entry.asked
    const next = await send(key === '' ? undefined : key).catch(() => START_FAILED)
    // An unchanged answer keeps the value, so views don't draw again.
    if (entry.asked === asked && JSON.stringify(next) !== JSON.stringify(entry.state()))
      entry.set(next)
    return next
  }
  const entryFor = (key: string): Entry => {
    const existing = entries.get(key)
    if (existing) return existing
    const [state, setState] = createSignal<AppSidecarState>(
      input.start ? { status: 'starting' } : UNAVAILABLE
    )
    const entry: Entry = { state, set: (next) => void setState(next), asked: 0 }
    entries.set(key, entry)
    return entry
  }
  /** The state for a key, starting its sidecar the first time it is read. */
  const read = (key: string): AppSidecarState => {
    const known = entries.has(key)
    const entry = entryFor(key)
    if (!known && input.start) void ask(key, entry, input.start)
    return entry.state()
  }
  const keyOf = (scope?: string) => scope ?? input.project() ?? ''
  return {
    // Read by key each time: a view that names no scope follows the open project.
    sidecar(scope) {
      read(keyOf(scope))
      return () => read(keyOf(scope))
    },
    async restartSidecar(scope) {
      if (!input.restart) return UNAVAILABLE
      const key = keyOf(scope)
      const entry = entryFor(key)
      // The other projects' answers may name the process this one replaces; the shell says next time.
      for (const other of entries.keys()) if (other !== key) entries.delete(other)
      entry.set({ status: 'starting' })
      return ask(key, entry, input.restart)
    },
    async sidecarFetch(path, init, scope) {
      if (!input.start) throw new AppHostError('sidecar unavailable')
      const { start } = input
      const key = keyOf(scope)
      read(key)
      // Nothing answered: the sidecar may have exited. The shell says what runs now, and starts
      // one again if it did.
      return fetchFromSidecar(
        () => read(key),
        path,
        init,
        () => void ask(key, entryFor(key), start)
      )
    },
    refresh() {
      const { start } = input
      if (!start || entries.size === 0) return
      const key = keyOf()
      for (const [other, entry] of entries) {
        const { status } = entry.state()
        if (status === 'starting') continue
        if (other !== key) entries.delete(other)
        else {
          if (status !== 'running') entry.set({ status: 'starting' })
          void ask(key, entry, start)
        }
      }
    },
  }
}
