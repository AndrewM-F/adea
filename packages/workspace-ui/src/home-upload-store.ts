/**
 * The one uploaded Home background, kept in this app's IndexedDB. On desktop
 * that database lives in the app's local data directory, beside the other
 * webview storage, so the converted WebP never leaves the device. It belongs to
 * the account that added it: `account-storage.ts` deletes it for another one.
 */

const DB = 'adea-home'
const STORE = 'background'
const KEY = 'upload'

const CHANGES = 'adea-home-upload'
/** Names this window on the channel, which also delivers to the window that posted. */
const WINDOW = Math.random().toString(36).slice(2)

/** Its `postMessage` takes no target origin: a channel only reaches this one. */
type Changes = Pick<BroadcastChannel, 'addEventListener' | 'close'> & {
  postMessage(message: unknown, transfer: readonly never[]): void
}
const changes = (): Changes | undefined =>
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANGES)

function announce(from: string): void {
  const channel = changes()
  channel?.postMessage(from, [])
  channel?.close()
}

/** Tells every window, this one too, that the upload went with the account that added it. */
export const announceHomeUploadDeleted = (): void => announce('')

/** Runs `listener` when another window changed the upload, or it was deleted. Answers with how to stop. */
export function onHomeUploadChanged(listener: () => void): () => void {
  const channel = changes()
  channel?.addEventListener('message', (event) => {
    if (event.data !== WINDOW) listener()
  })
  return () => channel?.close()
}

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
  announce(WINDOW)
}

export async function clearHomeUpload(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await run('readwrite', (store) => store.delete(KEY))
  announce(WINDOW)
}
