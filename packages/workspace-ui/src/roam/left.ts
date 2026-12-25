/* What someone left half done in a view of a session: a comment being written, the open file. It is
 * this window's own and stays while it is open, so looking at another session costs nothing. */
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

export const forgetRoamLeft = (): void => held.clear()
