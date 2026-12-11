import { createSignal, flush } from 'solid-js'

/**
 * The harnesses an order is kept for, in the order Adea prefers them until the person chooses
 * their own: Pi first, then the coding harnesses.
 */
export const harnessFamilyOrder = [
  'pi',
  'claude-code',
  'codex',
  'antigravity',
  'opencode',
  'cursor',
  'kiro',
  'devin',
  'hermes',
  'kilo',
  'gemini',
  'qwen',
  'goose',
  'copilot',
  'auggie',
] as const

/** Where this device keeps the order the person arranged. */
export const harnessOrderStorageKey = 'adea:harness-order:v1'

/**
 * A complete order from whatever was stored: known ids once each in the stored order, then any
 * the store did not mention in the default order. Anything unknown or repeated is dropped, so a
 * damaged record can never hide a harness or name one twice.
 */
export function normalizeHarnessOrder(stored: unknown): string[] {
  const known = new Set<string>(harnessFamilyOrder)
  const seen = new Set<string>()
  const order: string[] = []
  for (const id of Array.isArray(stored) ? stored : []) {
    if (typeof id === 'string' && known.has(id) && !seen.has(id)) {
      seen.add(id)
      order.push(id)
    }
  }
  for (const id of harnessFamilyOrder) if (!seen.has(id)) order.push(id)
  return order
}

/** `ids` arranged by `order`; ids the order does not know keep their place after the known ones. */
export function sortByHarnessOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  order: readonly string[]
): T[] {
  const rank = (item: T) => {
    const index = order.indexOf(idOf(item))
    return index === -1 ? order.length : index
  }
  return items.toSorted((a, b) => rank(a) - rank(b))
}

function safeStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function read(storage: Storage | undefined): string[] {
  try {
    const raw = storage?.getItem(harnessOrderStorageKey)
    return normalizeHarnessOrder(raw ? JSON.parse(raw) : undefined)
  } catch {
    return normalizeHarnessOrder(undefined)
  }
}

/**
 * The order of the harnesses on this device. The first installed harness in it is the default
 * for a new session. It is saved on the device only: each machine keeps its own, and nothing
 * about it goes to the account.
 */
export function createHarnessOrder(storage: Storage | undefined = safeStorage()) {
  // The order last saved, which the next move builds on: the signal's read lags its write
  // until the flush, so two moves in one turn would otherwise drop the first.
  let saved = read(storage)
  const [order, setOrder] = createSignal(saved)
  // Settings can be open in another window (its own copy of this store): its save reaches this
  // one through the storage event, so the order shown here never lags the one launches use.
  if (typeof window !== 'undefined' && storage !== undefined && storage === safeStorage()) {
    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== harnessOrderStorageKey) return
      saved = read(storage)
      setOrder(saved)
      flush()
    })
  }
  const persist = (next: string[]) => {
    // The screen only changes once the device has the new order, so a refused write is visible.
    if (storage) storage.setItem(harnessOrderStorageKey, JSON.stringify(next))
    saved = next
    setOrder(next)
    // Solid 2 applies signal writes on the next flush. The order is a persisted
    // preference: a caller that goes on to launch a session in the same turn
    // must see the order it just chose.
    flush()
  }
  return {
    /** The full order. Reactive. */
    order,
    /**
     * The order as the device holds it now, read from storage. A launch uses this, not the
     * signal: another copy of this store (another window, another bundle) may have saved the
     * person's choice after this one last read it.
     */
    current(): string[] {
      return storage ? read(storage) : saved
    },
    /** Moves `id` to sit before `beforeId`, or last when `beforeId` is undefined. */
    move(id: string, beforeId?: string): void {
      const current = saved
      if (!current.includes(id) || id === beforeId) return
      const rest = current.filter((entry) => entry !== id)
      const at = beforeId === undefined ? rest.length : rest.indexOf(beforeId)
      rest.splice(at === -1 ? rest.length : at, 0, id)
      persist(rest)
    },
    /** Moves `id` one place up or down. */
    nudge(id: string, direction: -1 | 1): void {
      const current = saved
      const index = current.indexOf(id)
      const target = index + direction
      if (index === -1 || target < 0 || target >= current.length) return
      const next = [...current]
      next.splice(index, 1)
      next.splice(target, 0, id)
      persist(next)
    },
    /** Puts `id` first. */
    makeDefault(id: string): void {
      const current = saved
      if (current[0] === id || !current.includes(id)) return
      persist([id, ...current.filter((entry) => entry !== id)])
    },
  }
}

/** The one store the app shares. */
export const harnessOrder = createHarnessOrder()

export type HarnessOrderStore = ReturnType<typeof createHarnessOrder>
