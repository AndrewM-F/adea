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
  action: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(db.transaction(STORE, mode).objectStore(STORE))
      request.addEventListener('success', () => resolve(request.result))
      request.addEventListener('error', () => reject(request.error))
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

export async function writeHomeUpload(blob: Blob): Promise<void> {
  await run('readwrite', (store) => store.put(blob, KEY))
}

export async function clearHomeUpload(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await run('readwrite', (store) => store.delete(KEY))
}
