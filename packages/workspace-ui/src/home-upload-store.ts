/**
 * The one uploaded Home background, kept in this app's IndexedDB. On desktop
 * that database lives in the app's local data directory, beside the other
 * webview storage, so the converted WebP never leaves the device.
 */

const DB = 'adea-home'
const STORE = 'background'
const KEY = 'upload'

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1)
    request.addEventListener('upgradeneeded', () => request.result.createObjectStore(STORE))
    request.addEventListener('success', () => resolve(request.result))
    request.addEventListener('error', () => reject(request.error))
  })
}

async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
  signal?: AbortSignal
): Promise<T> {
  const db = await open()
  try {
    signal?.throwIfAborted()
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode)
      const request = action(transaction.objectStore(STORE))
      request.addEventListener('error', () => reject(request.error))
      // A write that finds no room succeeds as a request and then fails to commit.
      const stop = () => transaction.abort()
      signal?.addEventListener('abort', stop)
      transaction.addEventListener('complete', () => {
        // A finished transaction throws when it is aborted.
        signal?.removeEventListener('abort', stop)
        resolve(request.result)
      })
      transaction.addEventListener('abort', () => {
        signal?.removeEventListener('abort', stop)
        reject(signal?.aborted ? signal.reason : transaction.error)
      })
    })
  } finally {
    db.close()
  }
}

export async function readHomeUpload(): Promise<Blob | undefined> {
  if (typeof indexedDB === 'undefined') return undefined
  try {
    const value = await run<unknown>('readonly', (store) => store.get(KEY))
    return value instanceof Blob ? value : undefined
  } catch {
    return undefined
  }
}

/** Keeps `blob` as the upload; `signal` ends the write and leaves the one from before. */
export async function writeHomeUpload(blob: Blob, signal?: AbortSignal): Promise<void> {
  await run('readwrite', (store) => store.put(blob, KEY), signal)
}

export async function clearHomeUpload(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await run('readwrite', (store) => store.delete(KEY))
}
