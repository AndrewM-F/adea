import { describe, expect, test } from 'bun:test'
import { Data, Effect, Layer } from 'effect'

import {
  CLIENT_CLOSED_STATUS,
  runPromiseRequest,
  runRequest,
  runRequestStep,
  runWriteRequest,
} from '../src/server/effect/boundary'
import { ControlPlaneClient } from '../src/server/effect/control-plane-port'
import { RequestAuthority } from '../src/server/effect/request-authority'
import { RuntimeConfig } from '../src/server/effect/runtime-config'
import {
  BackgroundWork,
  backgroundWorkLayer,
  RequestInfo,
  RequestResources,
  WorkerEnv,
} from '../src/server/effect/services'
import {
  openRequestScope,
  registerRequestCleanup,
  RequestAnsweredError,
  withRequestScope,
} from '../src/server/request-scope'

class NotFound extends Data.TaggedError('NotFound')<{ readonly id: string }> {}

const mapping = (error: NotFound) => new Response(`missing ${error.id}`, { status: 404 })

function counter() {
  const events: string[] = []
  const resource = (name: string) =>
    Effect.gen(function* () {
      const resources = yield* RequestResources
      return yield* resources.acquire(
        Effect.sync(() => {
          events.push(`open ${name}`)
          return name
        }),
        () => Effect.sync(() => events.push(`close ${name}`))
      )
    })
  return { events, resource }
}

const makeRequest = (signal?: AbortSignal) =>
  new Request('https://adea.test/api', signal ? { signal } : {})

describe('runRequest', () => {
  test('the program receives every request service, with this request in RequestInfo', async () => {
    const request = makeRequest()
    const response = await runRequest(
      Effect.gen(function* () {
        const info = yield* RequestInfo
        const services = [
          yield* WorkerEnv,
          yield* RequestResources,
          yield* BackgroundWork,
          yield* RequestAuthority,
          yield* ControlPlaneClient,
          yield* RuntimeConfig,
        ]
        return Response.json({
          sameRequest: info.request === request,
          provided: services.every((service) => service !== undefined),
        })
      }),
      { request, mapping }
    )
    expect(await response.json()).toEqual({ sameRequest: true, provided: true })
  })

  test('success answers with the program response and closes resources once', async () => {
    const { events, resource } = counter()
    const response = await runRequest(
      Effect.gen(function* () {
        const name = yield* resource('db')
        const { request } = yield* RequestInfo
        return new Response(`${name} ${new URL(request.url).pathname}`)
      }),
      { request: makeRequest(), mapping }
    )
    expect(await response.text()).toBe('db /api')
    expect(events).toEqual(['open db', 'close db'])
  })

  test('an expected failure goes through the mapping and still closes resources once', async () => {
    const { events, resource } = counter()
    const response = await runRequest(
      Effect.gen(function* () {
        yield* resource('db')
        return yield* new NotFound({ id: 'p1' })
      }),
      { request: makeRequest(), mapping }
    )
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('missing p1')
    expect(events).toEqual(['open db', 'close db'])
  })

  test('a client abort interrupts the program, answers 499 and closes resources once', async () => {
    const { events, resource } = counter()
    const controller = new AbortController()
    const pending = runRequest(
      Effect.gen(function* () {
        yield* resource('db')
        yield* Effect.sync(() => controller.abort())
        return yield* Effect.never
      }),
      { request: makeRequest(controller.signal), mapping }
    )
    const response = await pending
    expect(response.status).toBe(CLIENT_CLOSED_STATUS)
    expect(events).toEqual(['open db', 'close db'])
  })

  test('a client abort does not interrupt a write route: it runs to its end', async () => {
    const { events, resource } = counter()
    const controller = new AbortController()
    const response = await runWriteRequest(
      Effect.gen(function* () {
        yield* resource('db')
        yield* Effect.sync(() => {
          events.push('first write')
          controller.abort()
        })
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
        yield* Effect.sync(() => events.push('second write'))
        return new Response('committed', { status: 201 })
      }),
      { request: makeRequest(controller.signal), mapping }
    )
    expect(response.status).toBe(201)
    expect(await response.text()).toBe('committed')
    expect(events).toEqual(['open db', 'first write', 'second write', 'close db'])
  })

  test('a write route maps failures and defects like runRequest', async () => {
    const failed = await runWriteRequest(Effect.fail(new NotFound({ id: 'x' })), {
      request: makeRequest(),
      mapping,
    })
    expect(failed.status).toBe(404)
    const boom = new Error('boom')
    await expect(
      runWriteRequest(Effect.die(boom), { request: makeRequest(), mapping })
    ).rejects.toBe(boom)
  })

  test('a defect rethrows the original error; a RequestAnsweredError answers itself', async () => {
    const boom = new Error('boom')
    await expect(runRequest(Effect.die(boom), { request: makeRequest(), mapping })).rejects.toBe(
      boom
    )
    const answered = new Response('busy', { status: 503 })
    const response = await runRequest(
      Effect.die(new RequestAnsweredError(answered, 'session store down')),
      { request: makeRequest(), mapping }
    )
    expect(response).toBe(answered)
  })

  test('a temporary database failure answers 503 with Retry-After instead of a server error', async () => {
    const lost = new Error('Failed query', {
      cause: Object.assign(new Error('terminating connection'), { code: '57P01' }),
    })
    const response = await runWriteRequest(Effect.die(lost), { request: makeRequest(), mapping })
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(await response.json()).toMatchObject({ code: 'temporarily_unavailable' })
  })

  test('inside a retained scope, resources outlive the handler until the stream releases', async () => {
    const { events, resource } = counter()
    const scope = openRequestScope()
    const release = scope.retain()
    const response = await scope.run(() =>
      runRequest(
        Effect.gen(function* () {
          yield* resource('stream-db')
          return new Response('streaming')
        }),
        { request: makeRequest(), mapping }
      )
    )
    await scope.end()
    expect(response.status).toBe(200)
    expect(events).toEqual(['open stream-db'])
    release()
    await scope.completion
    expect(events).toEqual(['open stream-db', 'close stream-db'])
  })

  test('a Promise bridge inside a retained scope closes its cleanup once, after the hold is released', async () => {
    const events: string[] = []
    const scope = openRequestScope()
    const release = scope.retain()
    const response = await scope.run(() =>
      runPromiseRequest(makeRequest(), () => {
        events.push('open bridge-db')
        registerRequestCleanup(() => {
          events.push('close bridge-db')
        })
        return new Response('streaming')
      })
    )
    await scope.end()
    expect(response.status).toBe(200)
    expect(events).toEqual(['open bridge-db'])
    release()
    release()
    await scope.completion
    expect(events).toEqual(['open bridge-db', 'close bridge-db'])
  })

  test('a Promise step answers its value and closes its own scope', async () => {
    const events: string[] = []
    const value = await runRequestStep(() => {
      registerRequestCleanup(() => {
        events.push('close step-db')
      })
      return 'done'
    })
    expect(value).toBe('done')
    expect(events).toEqual(['close step-db'])
  })

  test('a resource acquired after the scope closed is released at once', async () => {
    const { events, resource } = counter()
    let late: Effect.Effect<string, never, RequestResources> | undefined
    await withRequestScope(() =>
      runRequest(
        Effect.gen(function* () {
          const resources = yield* RequestResources
          late = resource('late').pipe(Effect.provideService(RequestResources, resources))
          return new Response('ok')
        }),
        { request: makeRequest(), mapping }
      )
    )
    if (!late) throw new Error('late acquisition was not captured')
    await Effect.runPromise(late)
    expect(events).toEqual(['open late', 'close late'])
  })

  test('two concurrent requests never share request resources', async () => {
    const opened: string[] = []
    const closed: string[] = []
    const gate = Promise.withResolvers<void>()
    const program = (id: string) =>
      Effect.gen(function* () {
        const resources = yield* RequestResources
        const value = yield* resources.acquire(
          Effect.sync(() => {
            opened.push(id)
            return { id }
          }),
          (resource) => Effect.sync(() => closed.push(resource.id))
        )
        yield* Effect.promise(() => gate.promise)
        return new Response(value.id)
      })
    const first = withRequestScope(() =>
      runRequest(program('a'), { request: makeRequest(), mapping })
    )
    const second = withRequestScope(() =>
      runRequest(program('b'), { request: makeRequest(), mapping })
    )
    await Promise.resolve()
    gate.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(await a.text()).toBe('a')
    expect(await b.text()).toBe('b')
    expect(opened.toSorted()).toEqual(['a', 'b'])
    expect(closed.toSorted()).toEqual(['a', 'b'])
  })
})

describe('BackgroundWork', () => {
  test('a failing background task is logged, an interrupted one is not', async () => {
    const logged: string[] = []
    const layer = backgroundWorkLayer((entry) => logged.push(`${entry.event} ${entry.task}`))
    await Effect.runPromise(
      Effect.gen(function* () {
        const background = yield* BackgroundWork
        yield* background.run('fails', Effect.fail('nope'))
        yield* background.run('interrupted', Effect.interrupt)
        yield* background.run('succeeds', Effect.void)
      }).pipe(Effect.provide(Layer.mergeAll(layer)))
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(logged).toEqual(['background_task_failure fails'])
  })
})
