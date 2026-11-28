// The Effect port over the private R2 read, tested directly (adea#286 slice 9). The Promise facades
// are pinned by sim-r2-store.test.ts and sim-r2-prefix.test.ts; this file checks the typed failures
// and that a bucket fault is a defect, with a fake bucket that records every key it is asked for.
import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result } from 'effect'

import { createSimPrivateAssetReader } from '../src/server/sim-private-assets'
import { readSimPrefixedObject } from '../src/server/sim-r2-prefix'
import {
  readSimR2Asset,
  type SimR2Bucket,
  type SimR2Object,
  SimR2ObjectNotFound,
  SimR2Objects,
  SimR2PrefixRejected,
  simR2ObjectsOf,
} from '../src/server/sim-r2-store'

const LOCATION = 'agent-sim-export'
const stream = (text: string) => new Response(text).body as ReadableStream

function bucketWith(objects: Record<string, SimR2Object | Error>) {
  const asked: string[] = []
  const bucket: SimR2Bucket = {
    async get(key) {
      asked.push(key)
      const found = objects[key]
      if (found instanceof Error) throw found
      return found ?? null
    },
  }
  return { bucket, asked }
}

const run = <A, E>(effect: Effect.Effect<A, E, SimR2Objects>, bucket: SimR2Bucket) =>
  Effect.runPromiseExit(effect.pipe(Effect.provideService(SimR2Objects, simR2ObjectsOf(bucket))))

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  return Cause.findErrorOption(exit.cause)
}

const defectOf = <A, E>(exit: Exit.Exit<A, E>): unknown => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const defect = Cause.findDefect(exit.cause)
  if (!Result.isSuccess(defect)) throw new Error('expected a defect')
  return defect.success
}

describe('SimR2Objects port', () => {
  test('a present object comes back as the object', async () => {
    const body = stream('engine')
    const { bucket, asked } = bucketWith({ 'engine.js': { body } })
    const exit = await run(
      Effect.gen(function* () {
        const objects = yield* SimR2Objects
        return yield* objects.get('engine.js')
      }),
      bucket
    )
    expect(Exit.isSuccess(exit) && exit.value.body).toBe(body)
    expect(asked).toEqual(['engine.js'])
  })

  test('an absent object is the typed SimR2ObjectNotFound failure', async () => {
    const { bucket } = bucketWith({})
    const exit = await run(
      Effect.gen(function* () {
        const objects = yield* SimR2Objects
        return yield* objects.get('missing.js')
      }),
      bucket
    )
    const error = failureOf(exit)
    expect(Option.isSome(error)).toBe(true)
    expect(Option.getOrThrow(error)).toBeInstanceOf(SimR2ObjectNotFound)
    expect(Option.getOrThrow(error)).toMatchObject({
      _tag: 'SimR2ObjectNotFound',
      key: 'missing.js',
    })
  })

  test('a bucket that throws is a defect carrying the original error, not a typed failure', async () => {
    const boom = new Error('r2 is down')
    const { bucket } = bucketWith({ 'engine.js': boom })
    const exit = await run(
      Effect.gen(function* () {
        const objects = yield* SimR2Objects
        return yield* objects.get('engine.js')
      }),
      bucket
    )
    expect(Option.isNone(failureOf(exit))).toBe(true)
    expect(defectOf(exit)).toBe(boom)
  })
})

describe('readSimR2Asset', () => {
  test('answers the bytes and type of an object under the prefix', async () => {
    const { bucket, asked } = bucketWith({
      'run/engine.js': { body: stream('x'), httpMetadata: { contentType: 'text/plain' } },
    })
    const exit = await run(
      readSimR2Asset(
        { location: LOCATION, key: 'engine.js' },
        { location: LOCATION, prefix: 'run' }
      ),
      bucket
    )
    expect(Exit.isSuccess(exit) && exit.value.contentType).toBe('text/plain')
    expect(asked).toEqual(['run/engine.js'])
  })

  test('another location fails with NotFound and the bucket is not asked', async () => {
    const { bucket, asked } = bucketWith({ 'engine.js': { body: stream('x') } })
    const exit = await run(
      readSimR2Asset({ location: 'elsewhere', key: 'engine.js' }, { location: LOCATION }),
      bucket
    )
    expect(Option.getOrThrow(failureOf(exit))).toBeInstanceOf(SimR2ObjectNotFound)
    expect(asked).toEqual([])
  })

  test('an object without a body is a defect, not an absent object', async () => {
    const { bucket } = bucketWith({ 'none.js': { httpMetadata: {} } })
    const exit = await run(
      readSimR2Asset({ location: LOCATION, key: 'none.js' }, { location: LOCATION }),
      bucket
    )
    expect(Option.isNone(failureOf(exit))).toBe(true)
    expect((defectOf(exit) as Error).message).toBe('the R2 object came back without a body')
  })
})

describe('readSimPrefixedObject', () => {
  test('a refused key fails with SimR2PrefixRejected before the bucket is asked', async () => {
    const { bucket, asked } = bucketWith({})
    for (const key of ['../engine.js', 'a%2fb.js', '/abs.js']) {
      const exit = await run(readSimPrefixedObject(key, 'run'), bucket)
      expect(Option.getOrThrow(failureOf(exit))).toBeInstanceOf(SimR2PrefixRejected)
    }
    expect(asked).toEqual([])
  })

  test('a safe key is read under the prefix', async () => {
    const { bucket, asked } = bucketWith({ 'run/a.js': { body: stream('a') } })
    const exit = await run(readSimPrefixedObject('a.js', 'run'), bucket)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(asked).toEqual(['run/a.js'])
  })
})

describe('the reader over the port', () => {
  test('withheld keys never reach the port', async () => {
    const { bucket, asked } = bucketWith({ 'models/backgrounds/x.jpg': { body: stream('x') } })
    const reader = createSimPrivateAssetReader({
      location: LOCATION,
      read: async ({ location, key }) => {
        const exit = await run(readSimR2Asset({ location, key }, { location: LOCATION }), bucket)
        return Exit.isSuccess(exit) ? exit.value : null
      },
    })
    expect(await reader('models/backgrounds/x.jpg')).toBeNull()
    expect(asked).toEqual([])
  })
})
