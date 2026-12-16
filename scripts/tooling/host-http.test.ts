import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { runHostEffect } from './host-effect.ts'
import { scopedHostReader, scopedHostResponse } from './host-http.ts'

test('a rejected reader cancellation still aborts the request and releases the body lock', async () => {
  const timeline: string[] = []
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      timeline.push('cancel')
      return Promise.reject(new Error('foreign cancel failed'))
    },
  })

  await runHostEffect(
    Effect.scoped(
      Effect.gen(function* () {
        yield* scopedHostReader(body, () => {
          timeline.push('abort')
        })
        expect(body.locked).toBe(true)
      })
    )
  )

  expect(timeline).toEqual(['abort', 'cancel'])
  expect(body.locked).toBe(false)
})

test('a failed request is reported without leaving its signal active', async () => {
  const failure = new Error('dispatch failed')
  let signal: AbortSignal | undefined
  const request = scopedHostResponse<{ body: null }>((incoming) => {
    signal = incoming
    return Promise.reject(failure)
  })

  await expect(runHostEffect(Effect.scoped(request))).rejects.toBe(failure)
  expect(signal?.aborted).toBe(true)
})

test('a scoped response cancels an unread body when its lease closes', async () => {
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled += 1
    },
  })
  const response = { body, bodyUsed: false }
  const lease = scopedHostResponse(async () => response)

  await runHostEffect(
    Effect.scoped(
      Effect.gen(function* () {
        expect((yield* lease).response).toBe(response)
        expect(cancelled).toBe(0)
      })
    )
  )
  expect(cancelled).toBe(1)
})
