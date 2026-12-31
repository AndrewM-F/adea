/**
 * A small promise wrapper over one IndexedDB database. The page and the service worker both use it.
 * Read-only work keeps one connection so pages and the worker do not reopen it for every read;
 * writes and deletion open and close their own connection, and no write is retried after its
 * connection or database generation is gone.
 */
export type DatabaseGeneration = number

export type Database = Readonly<{
  get<T>(store: string, key: string): Promise<T | undefined>
  /** Reads several keys in one readonly transaction, in the same order as `reads`. */
  getMany(reads: readonly DatabaseRead[]): Promise<unknown[]>
  entries<T>(store: string): Promise<(readonly [key: string, value: T])[]>
  keys(store: string): Promise<string[]>
  put(
    store: string,
    key: string,
    value: unknown,
    expectedGeneration?: DatabaseGeneration
  ): Promise<void>
  /** Several writes that land together or not at all. */
  write(changes: readonly DatabaseChange[], expectedGeneration?: DatabaseGeneration): Promise<void>
  remove(store: string, key: string, expectedGeneration?: DatabaseGeneration): Promise<void>
  /** Deletes the whole database once no other connection holds it. */
  destroy(expectedGeneration?: DatabaseGeneration): Promise<void>
  /**
   * Changes whenever this page may have lost the database it was reading: another tab deleted or
   * upgraded it, its connection was closed behind it, or this page destroyed it.
   */
  generation(): DatabaseGeneration
}>

type DatabaseRead = Readonly<{ store: string; key: string }>

export type DatabaseChange =
  | Readonly<{ store: string; key: string; value: unknown }>
  /** From what is kept at that moment, so another tab's change in between is not written over. */
  | Readonly<{ store: string; key: string; update: (kept: unknown) => unknown }>
  | Readonly<{ store: string; key: string; delete: true }>
  | Readonly<{ store: string; clear: true }>

const REPLACED_MESSAGE = 'The offline database was replaced'
/** A frozen or busy tab can delay the versionchange that lets deletion finish. */
const DELETE_TIMEOUT_MS = 1_000

const replaced = () => new DOMException(REPLACED_MESSAGE, 'InvalidStateError')

export const isDatabaseReplaced = (error: unknown) =>
  (error as { name?: unknown; message?: unknown } | null)?.name === 'InvalidStateError' &&
  (error as { message?: unknown } | null)?.message === REPLACED_MESSAGE

/** One read connection per factory and database, shared by every wrapper the page or worker makes. */
type Connection = {
  opening?: Promise<IDBDatabase>
  handle?: IDBDatabase
  generation: number
  lifecycle?: boolean
}
const connections = new WeakMap<IDBFactory, Map<string, Connection>>()

function connectionFor(factory: IDBFactory, name: string): Connection {
  let byName = connections.get(factory)
  if (!byName) {
    byName = new Map()
    connections.set(factory, byName)
  }
  let connection = byName.get(name)
  if (!connection) {
    connection = { generation: 0 }
    byName.set(name, connection)
  }
  return connection
}

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

const execute = <T>(
  transaction: IDBTransaction,
  use: (transaction: IDBTransaction) => () => T
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const result = use(transaction)
    // Settles on the transaction, not the request: a write counts once it is durable.
    transaction.addEventListener('complete', () => resolve(result()))
    transaction.addEventListener('abort', () => reject(transaction.error))
    transaction.addEventListener('error', () => reject(transaction.error))
  })

export function openDatabase(
  name: string,
  stores: readonly string[],
  factory: IDBFactory = globalThis.indexedDB
): Database {
  // Happy-dom and server renders can construct a store without IndexedDB at all. Keep construction
  // lazy so only an actual operation fails, inside its promise, just as the store expects.
  const usableFactory = () =>
    (typeof factory === 'object' || typeof factory === 'function') && factory ? factory : undefined
  const available = usableFactory()
  const cache: Connection = available ? connectionFor(available, name) : { generation: 0 }
  const requireFactory = (): IDBFactory => {
    const value = usableFactory()
    if (!value) throw new TypeError('IndexedDB is not available')
    return value
  }

  const createStores = (opening: IDBOpenDBRequest) => {
    for (const store of stores)
      if (!opening.result.objectStoreNames.contains(store)) opening.result.createObjectStore(store)
  }

  /** Lets go of every connection this page knows and retires the generation they read. */
  const invalidate = (source?: IDBDatabase) => {
    cache.generation += 1
    const handle = cache.handle
    cache.handle = undefined
    cache.opening = undefined
    if (handle) handle.close()
    if (source && source !== handle) source.close()
  }

  /** Closes the kept read connection. What it read still stands, so the generation stays. */
  const release = () => {
    const handle = cache.handle
    cache.handle = undefined
    handle?.close()
  }

  // A hidden tab may be frozen next, and a frozen connection cannot answer versionchange. Let go
  // of the kept connection as soon as the page is hidden, and keep no new one while it stays so.
  // Hiding a page says nothing about the database: a draft being kept as someone switches apps is
  // still kept, and signing out still empties the store. `update` notices a database deleted since.
  if (
    !cache.lifecycle &&
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    cache.lifecycle = true
    document.addEventListener('visibilitychange', () => {
      if (isHidden()) release()
    })
  }

  const openRead = (): Promise<IDBDatabase> => {
    if (cache.handle) return Promise.resolve(cache.handle)
    if (cache.opening) return cache.opening
    let pending: Promise<IDBDatabase>
    pending = new Promise<IDBDatabase>((resolve, reject) => {
      const opening = requireFactory().open(name, 1)
      opening.addEventListener('upgradeneeded', () => createStores(opening))
      opening.addEventListener('success', () => {
        const database = opening.result
        if (cache.opening !== pending) {
          database.close()
          reject(replaced())
          return
        }
        cache.opening = undefined
        cache.handle = database
        // Another tab signing out deletes or upgrades this database: let go of it and make
        // everything that read the old generation fail closed instead of writing again.
        database.addEventListener('versionchange', () => invalidate(database))
        resolve(database)
      })
      opening.addEventListener('error', () => {
        if (cache.opening === pending) cache.opening = undefined
        reject(opening.error)
      })
    })
    cache.opening = pending
    void pending.catch(() => {
      if (cache.opening === pending) cache.opening = undefined
    })
    return pending
  }

  /** Writes and hidden pages never share the kept read connection; close them when done. */
  const openFresh = (onCreated?: () => void): Promise<IDBDatabase> =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const opening = requireFactory().open(name, 1)
      opening.addEventListener('upgradeneeded', () => {
        createStores(opening)
        onCreated?.()
      })
      opening.addEventListener('success', () => {
        const database = opening.result
        database.addEventListener('versionchange', () => invalidate(database))
        resolve(database)
      })
      opening.addEventListener('error', () => reject(opening.error))
    })

  async function read<T>(
    names: readonly string[],
    use: (transaction: IDBTransaction) => () => T
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const transient = isHidden()
      const database = await (transient ? openFresh() : openRead())
      try {
        let transaction: IDBTransaction
        try {
          transaction = database.transaction([...names], 'readonly')
        } catch (error) {
          // A versionchange may have just closed the kept connection: drop it and read the current
          // database once. Only read-only work retries; a write must never replay.
          if (attempt === 0 && (error as { name?: unknown } | null)?.name === 'InvalidStateError') {
            invalidate(database)
            continue
          }
          throw error
        }
        return await execute(transaction, use)
      } finally {
        if (transient) database.close()
        // Hidden while this connection was still opening: the page keeps none.
        else if (isHidden() && cache.handle === database) release()
      }
    }
  }

  async function update<T>(
    names: readonly string[],
    expectedGeneration: DatabaseGeneration | undefined,
    use: (transaction: IDBTransaction) => () => T,
    keepsValues: boolean
  ): Promise<T> {
    if (expectedGeneration !== undefined && expectedGeneration !== cache.generation)
      throw replaced()
    let created = false
    const database = await openFresh(() => {
      created = true
    })
    try {
      // While no connection was open here, another tab may have deleted the database the caller
      // read: opening it made an empty one, and what was read before must not go into it.
      if (created && keepsValues && expectedGeneration !== undefined) invalidate()
      if (expectedGeneration !== undefined && expectedGeneration !== cache.generation)
        throw replaced()
      let transaction: IDBTransaction
      try {
        transaction = database.transaction([...names], 'readwrite')
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'InvalidStateError') invalidate(database)
        throw error
      }
      return await execute(transaction, use)
    } finally {
      database.close()
    }
  }

  const write = async (
    changes: readonly DatabaseChange[],
    expectedGeneration?: DatabaseGeneration
  ) => {
    if (changes.length === 0) return
    await update(
      [...new Set(changes.map(({ store }) => store))],
      expectedGeneration,
      (transaction) => {
        for (const change of changes) {
          const store = transaction.objectStore(change.store)
          if ('clear' in change) store.clear()
          else if ('delete' in change) store.delete(change.key)
          else if ('update' in change) {
            const kept = store.get(change.key)
            kept.addEventListener('success', () =>
              store.put(change.update(kept.result), change.key)
            )
          } else store.put(change.value, change.key)
        }
        return () => undefined
      },
      changes.some((change) => 'value' in change || 'update' in change)
    )
  }

  return {
    get: <T>(store: string, key: string) =>
      read([store], (transaction) => {
        const request = transaction.objectStore(store).get(key)
        return () => request.result as T | undefined
      }),
    getMany: (reads) => {
      if (reads.length === 0) return Promise.resolve([])
      return read([...new Set(reads.map(({ store }) => store))], (transaction) => {
        const requests = reads.map(({ store, key }) => transaction.objectStore(store).get(key))
        return () => requests.map((request) => request.result as unknown)
      })
    },
    entries: <T>(store: string) =>
      read([store], (transaction) => {
        const keys = transaction.objectStore(store).getAllKeys()
        const values = transaction.objectStore(store).getAll()
        return () =>
          keys.result.map((key, index) => [String(key), values.result[index] as T] as const)
      }),
    keys: (store) =>
      read([store], (transaction) => {
        const keys = transaction.objectStore(store).getAllKeys()
        return () => keys.result.map(String)
      }),
    put: (store, key, value, expectedGeneration) =>
      write([{ store, key, value }], expectedGeneration),
    write,
    remove: (store, key, expectedGeneration) =>
      write([{ store, key, delete: true }], expectedGeneration),
    destroy: async (expectedGeneration) => {
      if (expectedGeneration !== undefined && expectedGeneration !== cache.generation)
        throw replaced()
      invalidate()
      await new Promise<void>((resolve, reject) => {
        const request = requireFactory().deleteDatabase(name)
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (settle: () => void) => {
          if (timer !== undefined) clearTimeout(timer)
          request.removeEventListener('success', onSuccess)
          request.removeEventListener('error', onError)
          request.removeEventListener('blocked', onBlocked)
          settle()
        }
        const onSuccess = () => finish(resolve)
        const onError = () =>
          finish(() =>
            reject(
              request.error ??
                new DOMException('Could not delete the offline database', 'UnknownError')
            )
          )
        const onBlocked = () =>
          finish(() =>
            reject(
              new DOMException(
                'Deleting the offline database was blocked by another open connection',
                'AbortError'
              )
            )
          )
        request.addEventListener('success', onSuccess)
        request.addEventListener('error', onError)
        request.addEventListener('blocked', onBlocked)
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new DOMException(
                  'Deleting the offline database timed out; another connection is still open',
                  'TimeoutError'
                )
              )
            ),
          DELETE_TIMEOUT_MS
        )
      })
    },
    generation: () => cache.generation,
  }
}
