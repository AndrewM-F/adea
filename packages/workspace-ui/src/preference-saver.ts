import { PreferenceSaveOutcomeUnknown } from './preferences'

export type PreferenceSaveState = 'saving' | 'saved' | 'error' | 'unknown'

/**
 * Serialises what the Settings dialog shows while preference writes overlap.
 * Every save shows its value at once. Only the newest save may report back its
 * stored value or state, so an older response never overwrites a newer pick.
 * The last value known to be persisted is tracked separately: when the newest
 * pick is a revertable one that failed, the screen returns to that value once
 * every write has settled, whichever order the writes failed in. An unknown
 * outcome remains unresolved until a newer save or an authoritative reload wins.
 */
export function createPreferenceSaver<T>(options: {
  read(): T
  write(value: T): void
  /** Persists the value relative to what was shown and resolves what was stored. */
  persist(value: T, previous: T): Promise<T> | undefined
  state(next: PreferenceSaveState): void
}) {
  let latest = 0
  let pending = 0
  let failed = false
  let confirmed: T
  let lastSuccessfulOperation = 0
  let unresolvedUnknownOperation: number | undefined
  let latestState: PreferenceSaveState | 'idle' = 'idle'

  const setLatestState = (next: PreferenceSaveState) => {
    latestState = next
    options.state(next)
  }

  const run = async (next: T, revertable: boolean): Promise<boolean> => {
    const mine = ++latest
    const previous = options.read()
    // With nothing in flight, what is shown is the last settled value.
    // Keep the last confirmed value if the visible choice has an unknown outcome.
    if (!pending && unresolvedUnknownOperation === undefined) confirmed = previous
    failed = false
    options.write(next)
    const request = options.persist(next, previous)
    if (!request) {
      if (revertable && unresolvedUnknownOperation === undefined) options.write(confirmed)
      return false
    }
    setLatestState('saving')
    pending++
    let persisted = false
    try {
      const stored = await request
      persisted = true
      if (mine >= lastSuccessfulOperation) {
        confirmed = stored
        lastSuccessfulOperation = mine
        if (unresolvedUnknownOperation !== undefined && unresolvedUnknownOperation < mine) {
          unresolvedUnknownOperation = undefined
        }
      }
      if (mine === latest) {
        options.write(confirmed)
        setLatestState('saved')
      }
    } catch (error) {
      if (error instanceof PreferenceSaveOutcomeUnknown) {
        if (mine > lastSuccessfulOperation) {
          unresolvedUnknownOperation = Math.max(unresolvedUnknownOperation ?? 0, mine)
        }
        if (mine === latest) {
          failed = false
          setLatestState('unknown')
        } else if (latestState === 'error' && unresolvedUnknownOperation !== undefined) {
          // A newer definite failure cannot erase an older still-uncertain write.
          failed = false
          setLatestState('unknown')
        }
      } else if (mine === latest) {
        if (unresolvedUnknownOperation !== undefined) {
          failed = false
          setLatestState('unknown')
        } else {
          setLatestState('error')
          failed = revertable
        }
      }
    }
    if (!--pending && failed) {
      failed = false
      if (unresolvedUnknownOperation === undefined) {
        options.write(confirmed)
      } else {
        setLatestState('unknown')
      }
    }
    return persisted
  }

  return {
    /** Resolves true only when the value was persisted. */
    save: (next: T) => run(next, false),
    /**
     * Like `save`, but when the newest pick fails the screen returns to the last
     * value known to be persisted, once no write is still in flight.
     */
    saveOrRevert: (change: (current: T) => T) => run(change(options.read()), true),
    /**
     * Loads authoritative preferences after an uncertain write. The result is
     * ignored if a newer save starts before the load completes.
     */
    async reconcile(load: () => Promise<T>): Promise<'applied' | 'failed' | 'superseded'> {
      const mine = latest
      try {
        const loaded = await load()
        if (latest !== mine) return 'superseded'
        confirmed = loaded
        lastSuccessfulOperation = Math.max(lastSuccessfulOperation, mine)
        if (unresolvedUnknownOperation !== undefined && unresolvedUnknownOperation <= mine) {
          unresolvedUnknownOperation = undefined
        }
        failed = false
        options.write(loaded)
        setLatestState('saved')
        return 'applied'
      } catch {
        if (latest !== mine) return 'superseded'
        if (unresolvedUnknownOperation !== undefined) {
          failed = false
          setLatestState('unknown')
        }
        return 'failed'
      }
    },
  }
}
