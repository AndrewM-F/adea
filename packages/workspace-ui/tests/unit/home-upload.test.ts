import { describe, expect, test } from 'bun:test'
import {
  convertHomeUpload,
  createHomeUploadRunner,
  type HomeStillCodec,
  type HomeUploadState,
} from '../../src/home-webp'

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

  test('a failed conversion reports the short failure', async () => {
    const states: HomeUploadState[] = []
    const runner = createHomeUploadRunner({
      convert: async () => {
        throw new Error('decoder fell over')
      },
      commit: async () => {},
      onState: (state) => states.push(state),
    })
    await runner.start(png())
    expect(states.at(-1)).toEqual({
      kind: 'failed',
      message: 'Couldn’t convert. Try a shorter clip.',
    })
  })
})
