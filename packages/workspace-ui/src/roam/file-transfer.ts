// Moving file bytes over a Roam connection, a piece at a time. A file is whole only when the other
// side said so: a cut transfer is an error, never a shorter file.
import { type RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamFilesOps, RoamUpload } from '@adea-ai/types/roam/files'

export type FilesConnection = RoamConnection<RoamFilesOps>
export type FilesPlace = Readonly<{ workspace?: string; machine: string }>

type TransferOptions = Readonly<{
  signal?: AbortSignal
  /** 0 to 100. */
  onProgress?: (percent: number) => void
}>

const percent = (done: number, size: number) => (size === 0 ? 100 : (done / size) * 100)

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  return btoa(binary)
}

function bytesOf(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Sends `file` through an upload that `begin` opened. Answers with the path it landed at. */
export async function sendFile(
  roam: FilesConnection,
  begin: () => Promise<RoamUpload>,
  file: Blob,
  options: TransferOptions = {}
): Promise<string> {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  const { upload, chunk } = await begin()
  try {
    for (let offset = 0; offset < file.size; offset += chunk) {
      signal?.throwIfAborted()
      const piece = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer())
      await roam.call('files.uploadChunk', { upload, offset, data: base64(piece) })
      onProgress?.(percent(offset + piece.length, file.size))
    }
    for (;;) {
      signal?.throwIfAborted()
      // Each answer comes when the file landed, or after a few seconds of waiting for it.
      const ended = await roam.call('files.uploadFinish', { upload })
      if (ended.kind === 'saved') return ended.path
    }
  } catch (error) {
    // Already gone when Roam refused it; then this answers that nothing was cancelled.
    void roam.call('files.uploadCancel', { upload }).catch(() => {})
    throw error
  }
}

/** Reads a whole file. Rejects with `too_large` before any bytes when it is over `max`. */
export function readFile(
  roam: FilesConnection,
  input: FilesPlace & Readonly<{ path: string; max?: number }>,
  options: TransferOptions = {}
): Promise<Blob> {
  const { signal, onProgress } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RoamError('cancelled'))
      return
    }
    let pieces: Uint8Array<ArrayBuffer>[] = []
    let size = -1
    let read = 0
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      settle()
      // The watch may not have returned its stop yet when its first event settles this.
      queueMicrotask(() => stop())
    }
    const fail = (error: RoamError) => finish(() => reject(error))
    const abort = () => fail(new RoamError('cancelled'))
    const stop = roam.watch('files.download', input, {
      onEvent(event) {
        if (settled) return
        if (event.kind === 'start') {
          // A reconnect starts the read again, from the file as it is then.
          pieces = []
          size = event.size
          read = 0
        } else if (event.kind === 'data') {
          const piece = bytesOf(event.data)
          if (event.offset !== read || read + piece.length > size) {
            fail(new RoamError('unavailable'))
            return
          }
          pieces.push(piece)
          read += piece.length
          onProgress?.(percent(read, size))
        } else if (read !== size || event.size !== size) fail(new RoamError('unavailable'))
        else finish(() => resolve(new Blob(pieces)))
      },
      onEnd: (error) => fail(error ?? new RoamError('unavailable')),
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Saves a file's bytes under its name. The page never opens them itself. */
export function saveBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

const FILE_ERRORS: Partial<Record<RoamError['code'], string>> = {
  forbidden: 'You do not have access to this file or folder.',
  not_found: 'This file or folder is not there.',
  conflict: 'A file with this name is already there.',
  too_large: 'This file is too large.',
  unavailable: 'The machine did not answer. Try again.',
  busy: 'Too many uploads at once. Try again in a moment.',
  off: 'Roam is off for this workspace.',
}

/** A failure in words. Never the error's own message, which may name a path. */
export function fileErrorText(error: unknown): string {
  return (
    (error instanceof RoamError ? FILE_ERRORS[error.code] : undefined) ??
    'That did not work. Try again.'
  )
}

export function wasCancelled(error: unknown): boolean {
  return (
    (error instanceof RoamError && error.code === 'cancelled') ||
    (error instanceof DOMException && error.name === 'AbortError')
  )
}
