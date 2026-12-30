/* What someone left half done in a view of a session: a comment being written, the open file. It is
 * this window's own and stays while it is open, so looking at another session costs nothing. Words
 * the person typed are also kept on this device, so that a reload or a quit does not lose them. */
import { onAccountStorageCleared } from '../account-storage'
import { keepText, keptText } from './kept-drafts'

const held = new Map<string, unknown>()

export type RoamLeft<T> = Readonly<{ get(): T | undefined; set(value: T | undefined): void }>

export function roamLeft<T>(key: string): RoamLeft<T> {
  return {
    get: () => held.get(key) as T | undefined,
    set(value) {
      if (value === undefined) held.delete(key)
      else held.set(key, value)
    },
  }
}

/** The same for typed words. `read` says whether what was kept is what it should be. */
export function roamTyped<T>(key: string, read: (kept: unknown) => T | undefined): RoamLeft<T> {
  const here = roamLeft<T>(key)
  const at = `typed:${key}`
  return {
    get() {
      if (held.has(key)) return here.get()
      try {
        return read(JSON.parse(keptText(at) ?? 'null'))
      } catch {
        return undefined
      }
    },
    set(value) {
      here.set(value)
      keepText(at, value === undefined ? '' : JSON.stringify(value))
    },
  }
}

/** The fields of a kept object, or none. */
export const keptFields = (kept: unknown): Readonly<Record<string, unknown>> =>
  kept !== null && typeof kept === 'object' ? { ...kept } : {}

export const forgetRoamLeft = (): void => held.clear()

onAccountStorageCleared(forgetRoamLeft)
