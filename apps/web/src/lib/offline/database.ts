/**
 * A small promise wrapper over one IndexedDB database. The page and the service worker both use it,
 * so it opens per call and closes at once: an open handle would hold up the deletion sign-out does.
 */
export type Database = Readonly<{
  get<T>(store: string, key: string): Promise<T | undefined>
  entries<T>(store: string): Promise<(readonly [key: string, value: T])[]>
  keys(store: string): Promise<string[]>
  put(store: string, key: string, value: unknown): Promise<void>
  /** Several writes that land together or not at all. */
  write(changes: readonly DatabaseChange[]): Promise<void>
  remove(store: string, key: string): Promise<void>
  /** Deletes the whole database. */
  destroy(): Promise<void>
}>

export type DatabaseChange =
  | Readonly<{ store: string; key: string; value: unknown }>
  /** From what is kept at that moment, so another tab's change in between is not written over. */
  | Readonly<{ store: string; key: string; update: (kept: unknown) => unknown }>
  | Readonly<{ store: string; key: string; delete: true }>
  | Readonly<{ store: string; clear: true }>

export function openDatabase(
  name: string,
  stores: readonly string[],
  factory: IDBFactory = globalThis.indexedDB
): Database {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const opening = factory.open(name, 1)
      opening.addEventListener('upgradeneeded', () => {
        for (const store of stores) opening.result.createObjectStore(store)
      })
      opening.addEventListener('success', () => {
        // Another tab signing out deletes the database: let go of it.
        opening.result.addEventListener('versionchange', () => opening.result.close())
        resolve(opening.result)
      })
      opening.addEventListener('error', () => reject(opening.error))
    })

  async function run<T>(
    mode: IDBTransactionMode,
    names: readonly string[],
    use: (transaction: IDBTransaction) => () => T
  ): Promise<T> {
    const database = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = database.transaction([...names], mode)
        const result = use(transaction)
        // Settles on the transaction, not the request: a write counts once it is durable.
        transaction.addEventListener('complete', () => resolve(result()))
        transaction.addEventListener('abort', () => reject(transaction.error))
        transaction.addEventListener('error', () => reject(transaction.error))
      })
    } finally {
      database.close()
    }
  }

  const write = async (changes: readonly DatabaseChange[]) => {
    if (changes.length === 0) return
    await run('readwrite', [...new Set(changes.map(({ store }) => store))], (transaction) => {
      for (const change of changes) {
        const store = transaction.objectStore(change.store)
        if ('clear' in change) store.clear()
        else if ('delete' in change) store.delete(change.key)
        else if ('update' in change) {
          const kept = store.get(change.key)
          kept.addEventListener('success', () => store.put(change.update(kept.result), change.key))
        } else store.put(change.value, change.key)
      }
      return () => undefined
    })
  }

  return {
    get: <T>(store: string, key: string) =>
      run('readonly', [store], (transaction) => {
        const request = transaction.objectStore(store).get(key)
        return () => request.result as T | undefined
      }),
    entries: <T>(store: string) =>
      run('readonly', [store], (transaction) => {
        const keys = transaction.objectStore(store).getAllKeys()
        const values = transaction.objectStore(store).getAll()
        return () =>
          keys.result.map((key, index) => [String(key), values.result[index] as T] as const)
      }),
    keys: (store) =>
      run('readonly', [store], (transaction) => {
        const keys = transaction.objectStore(store).getAllKeys()
        return () => keys.result.map(String)
      }),
    put: (store, key, value) => write([{ store, key, value }]),
    write,
    remove: (store, key) => write([{ store, key, delete: true }]),
    destroy: () =>
      new Promise((resolve) => {
        const request = factory.deleteDatabase(name)
        for (const event of ['success', 'error', 'blocked'])
          request.addEventListener(event, () => resolve())
      }),
  }
}
