import { afterEach, describe, expect, test } from 'bun:test'
import { readHomeUpload, writeHomeUpload } from '../../src/home-upload-store'
import {
  convertHomeUpload,
  createHomeUploadRunner,
  type HomeStillCodec,
  type HomeUploadState,
} from '../../src/home-webp'
import { readWebpChunks } from '../../src/home-webp-mux'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

const png = () => new File([new Uint8Array([1, 2, 3])], 'still.png', { type: 'image/png' })

describe('still-image conversion', () => {
  test('Cancel during a slow encode rejects as aborted, even when the encode finishes', async () => {
    const encoded = deferred<Uint8Array>()
    let closed = false
    const codec: HomeStillCodec = {
      decode: async () =>
        ({ width: 640, height: 360, close: () => (closed = true) }) as unknown as Awaited<
          ReturnType<HomeStillCodec['decode']>
        >,
      encode: () => encoded.promise,
    }
    const controller = new AbortController()
    const result = convertHomeUpload(png(), () => {}, controller.signal, codec)
    await Promise.resolve()
    controller.abort()
    encoded.resolve(new Uint8Array([9]))
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(closed).toBe(true)
  })
})

const failure = async (file: File, convert: () => Promise<Blob>, room = true) => {
  const states: HomeUploadState[] = []
  const runner = createHomeUploadRunner({
    convert,
    commit: async () => {
      if (!room) throw new DOMException('Full', 'QuotaExceededError')
    },
    onState: (state) => states.push(state),
  })
  await runner.start(file)
  const last = states.at(-1)
  return last?.kind === 'failed' ? last.message : last?.kind
}

const broken = async () => {
  throw new Error('decoder fell over')
}

describe('upload runner', () => {
  test('an older conversion that finishes after a newer one never commits', async () => {
    const first = deferred<Blob>()
    const second = deferred<Blob>()
    const pending = [first, second]
    const committed: string[] = []
    const states: HomeUploadState[] = []
    const runner = createHomeUploadRunner({
      convert: () => pending.shift()!.promise,
      commit: async (blob) => void committed.push(await blob.text()),
      onState: (state) => states.push(state),
    })
    const older = runner.start(png())
    const newer = runner.start(png())
    second.resolve(new Blob(['newer']))
    await newer
    first.resolve(new Blob(['older']))
    await older
    expect(committed).toEqual(['newer'])
    expect(states.at(-1)).toEqual({ kind: 'idle' })
  })

  test('Cancel drops the running conversion and leaves the state idle', async () => {
    const only = deferred<Blob>()
    const committed: Blob[] = []
    const states: HomeUploadState[] = []
    const runner = createHomeUploadRunner({
      convert: () => only.promise,
      commit: async (blob) => void committed.push(blob),
      onState: (state) => states.push(state),
    })
    const run = runner.start(png())
    runner.cancel()
    only.resolve(new Blob(['late']))
    await run
    expect(committed).toEqual([])
    expect(states.at(-1)).toEqual({ kind: 'idle' })
  })

  test('Cancel while the converted file is being saved ends the save', async () => {
    const saving = deferred<void>()
    const states: HomeUploadState[] = []
    let ended = false
    const runner = createHomeUploadRunner({
      convert: async () => new Blob(['done']),
      commit: async (_blob, signal) => {
        signal.addEventListener('abort', () => (ended = true))
        await saving.promise
      },
      onState: (state) => states.push(state),
    })
    const run = runner.start(png())
    await Promise.resolve()
    runner.cancel()
    saving.resolve()
    await run
    expect(ended).toBe(true)
    expect(states.at(-1)).toEqual({ kind: 'idle' })
  })

  test('a failure says what to do about the file that was chosen', async () => {
    const clip = new File([new Uint8Array([1])], 'clip.mp4', { type: 'video/mp4' })
    expect(await failure(clip, broken)).toBe('Couldn’t convert. Try a shorter clip.')
    expect(await failure(png(), broken)).toBe('Couldn’t convert. Try another image.')
    expect(await failure(png(), async () => new Blob(['ok']), false)).toBe(
      'Not enough storage for this background.'
    )
  })
})

/** The smallest file the muxer takes as one frame. */
const frame = () => {
  const bytes = new Uint8Array(22)
  bytes.set(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))
  bytes[16] = 2
  return bytes
}
const encodeOnly = { encode: async () => frame() } as unknown as HomeStillCodec
const framesOf = async (blob: Blob) =>
  readWebpChunks(new Uint8Array(await blob.arrayBuffer())).filter(({ fourcc }) => fourcc === 'ANMF')
    .length

const replaced = new Map<string, PropertyDescriptor | undefined>()
function replaceGlobal(name: string, value: unknown) {
  replaced.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
afterEach(() => {
  for (const [name, own] of replaced)
    if (own) Object.defineProperty(globalThis, name, own)
    else Reflect.deleteProperty(globalThis, name)
  replaced.clear()
})

describe('moving uploads', () => {
  test('a GIF still being read when its track is ready keeps every frame', async () => {
    // Chrome's decoder names the track after the first chunk and counts frames as they arrive.
    const selectedTrack = { frameCount: 1 }
    replaceGlobal(
      'ImageDecoder',
      class {
        tracks = { ready: Promise.resolve(), selectedTrack }
        completed = new Promise<void>((done) =>
          setTimeout(() => {
            selectedTrack.frameCount = 6
            done()
          })
        )
        decode = async () => ({
          image: { displayWidth: 64, displayHeight: 36, duration: 100_000, close() {} },
        })
        close() {}
      }
    )
    const gif = new File([new Uint8Array(8)], 'loop.gif', { type: 'image/gif' })
    expect(await framesOf(await convertHomeUpload(gif, () => {}, undefined, encodeOnly))).toBe(6)
  })

  test('a recording that does not say its length stops at its end', async () => {
    // As Chrome plays a MediaRecorder WebM: endless until a seek passes the last frame.
    class Clip extends EventTarget {
      duration = Infinity
      videoWidth = 64
      videoHeight = 36
      #at = 0
      set src(_url: string) {
        setTimeout(() => this.dispatchEvent(new Event('loadeddata')))
      }
      get currentTime() {
        return this.#at
      }
      set currentTime(at: number) {
        if (at >= 2) this.duration = 2
        this.#at = Math.min(at, this.duration)
        setTimeout(() => this.dispatchEvent(new Event('seeked')))
      }
      removeAttribute() {}
      load() {}
    }
    replaceGlobal('document', { createElement: () => new Clip() })
    const clip = new File([new Uint8Array(8)], 'recording.webm', { type: 'video/webm' })
    expect(await framesOf(await convertHomeUpload(clip, () => {}, undefined, encodeOnly))).toBe(24)
  })
})

const later = (target: EventTarget, event: string) =>
  setTimeout(() => target.dispatchEvent(new Event(event)))

/** IndexedDB as Chrome runs it: a write succeeds, then its transaction commits or aborts. */
function database(full: boolean, beforeCommit: (value: unknown) => void = () => {}) {
  let kept: unknown
  const transaction = () => {
    const tx = Object.assign(new EventTarget(), {
      error: null as DOMException | null,
      ended: false,
      abort() {
        tx.ended = true
        tx.dispatchEvent(new Event('abort'))
      },
      objectStore: () => ({
        get: () => ask(() => kept),
        put: (value: unknown) => ask(() => undefined, value),
      }),
    })
    const ask = (result: () => unknown, value?: unknown) => {
      const request = Object.assign(new EventTarget(), { result: result() })
      later(request, 'success')
      setTimeout(() => {
        if (value) beforeCommit(value)
        if (tx.ended) return
        if (value && full) tx.error = new DOMException('Full', 'QuotaExceededError')
        else if (value) kept = value
        tx.dispatchEvent(new Event(tx.error ? 'abort' : 'complete'))
      }, 5)
      return request
    }
    return tx
  }
  return {
    open: () => {
      const request = Object.assign(new EventTarget(), { result: { transaction, close() {} } })
      later(request, 'success')
      return request
    },
  }
}

describe('the stored upload', () => {
  test('an upload the device has no room for is refused, not taken as saved', async () => {
    replaceGlobal('indexedDB', database(true))
    await expect(writeHomeUpload(new Blob(['x']))).rejects.toMatchObject({
      name: 'QuotaExceededError',
    })
  })

  test('a cancelled write keeps the picture from before', async () => {
    const controller = new AbortController()
    let writes = 0
    replaceGlobal(
      'indexedDB',
      database(false, () => {
        if ((writes += 1) === 2) controller.abort()
      })
    )
    await writeHomeUpload(new Blob(['before']))
    await expect(writeHomeUpload(new Blob(['after']), controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(await (await readHomeUpload())?.text()).toBe('before')
  })

  test('a write tells the other windows once it is kept', async () => {
    replaceGlobal('indexedDB', database(false))
    const other = new BroadcastChannel('adea-home-upload')
    const seen = new Promise<string | undefined>((resolve) =>
      other.addEventListener('message', async () => resolve(await (await readHomeUpload())?.text()))
    )
    try {
      await writeHomeUpload(new Blob(['new']))
      expect(await Promise.race([seen, new Promise((end) => setTimeout(end, 500, 'untold'))])).toBe(
        'new'
      )
    } finally {
      other.close()
    }
  })

  test('a write resolves once it is kept', async () => {
    replaceGlobal('indexedDB', database(false))
    await writeHomeUpload(new Blob(['x']))
    expect(await (await readHomeUpload())?.text()).toBe('x')
  })
})

test('an uploaded background counts as saved only once its transaction commits', async () => {
  // A database that takes the write and then refuses the commit, as a full disk does.
  const db = {
    close: () => {},
    transaction() {
      const transaction = Object.assign(new EventTarget(), {
        error: new DOMException('full', 'QuotaExceededError'),
        objectStore: () => ({
          put() {
            const request = Object.assign(new EventTarget(), { result: 'upload', error: null })
            queueMicrotask(() => {
              request.dispatchEvent(new Event('success'))
              queueMicrotask(() => transaction.dispatchEvent(new Event('abort')))
            })
            return request
          },
        }),
      })
      return transaction
    },
  }
  const before = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open() {
        const request = Object.assign(new EventTarget(), { result: db })
        queueMicrotask(() => request.dispatchEvent(new Event('success')))
        return request
      },
    },
  })
  try {
    await expect(writeHomeUpload(new Blob(['webp']))).rejects.toMatchObject({
      name: 'QuotaExceededError',
    })
  } finally {
    if (before) Object.defineProperty(globalThis, 'indexedDB', before)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  }
})
