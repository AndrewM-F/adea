import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Effect } from 'effect'

import { CLIENT_CLOSED_STATUS, runRequest, settledStep } from '../src/server/effect/boundary'
import { RequestResources } from '../src/server/effect/services'

// Resolving the principal can claim a temporary credential or provision a desktop principal, and
// the resolver takes no cancellation signal. A read interrupted by a client abort must wait for it
// to settle before the request scope closes the resources it uses (review of !417 / !434).

const mapping = () => new Response('mapped', { status: 500 })

function deferred<A>() {
  let resolve!: (value: A) => void
  const promise = new Promise<A>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('settledStep', () => {
  test('a client abort during a settling step waits for it before closing resources', async () => {
    const events: string[] = []
    const controller = new AbortController()
    const step = deferred<string>()
    let answered = false
    const pending = runRequest(
      Effect.gen(function* () {
        const resources = yield* RequestResources
        yield* resources.acquire(
          Effect.sync(() => events.push('open db')),
          () => Effect.sync(() => events.push('close db'))
        )
        const value = yield* settledStep(() => {
          controller.abort()
          return step.promise.then((result) => {
            events.push(`settled ${result}`)
            return result
          })
        })
        events.push(`after ${value}`)
        return new Response(value)
      }),
      { request: new Request('https://adea.test/api', { signal: controller.signal }), mapping }
    ).then((response) => {
      answered = true
      return response
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toBe(false)
    expect(events).toEqual(['open db'])

    step.resolve('principal')
    const response = await pending
    expect(response.status).toBe(CLIENT_CLOSED_STATUS)
    expect(events).toEqual(['open db', 'settled principal', 'close db'])
  })

  test('an ordinary promise step is abandoned at once on abort (why settledStep exists)', async () => {
    const events: string[] = []
    const controller = new AbortController()
    const step = deferred<string>()
    const response = await runRequest(
      Effect.gen(function* () {
        const resources = yield* RequestResources
        yield* resources.acquire(
          Effect.sync(() => events.push('open db')),
          () => Effect.sync(() => events.push('close db'))
        )
        return yield* Effect.promise(() => {
          controller.abort()
          return step.promise.then((value) => new Response(value))
        })
      }),
      { request: new Request('https://adea.test/api', { signal: controller.signal }), mapping }
    )
    expect(response.status).toBe(CLIENT_CLOSED_STATUS)
    expect(events).toEqual(['open db', 'close db'])
    step.resolve('late')
  })
})

const source = join(import.meta.dir, '../src')

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return files(path)
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : []
  })
}

describe('principal resolution inside Effect programs', () => {
  test('never runs as an interruptible Effect.promise', () => {
    const offenders = files(source)
      .filter((path) =>
        /Effect\.(promise|tryPromise)\(\s*(\(\)\s*=>\s*[\w.]*[Pp]rincipal\(|resolve\))/.test(
          readFileSync(path, 'utf8')
        )
      )
      .map((path) => relative(source, path))
    expect(offenders).toEqual([])
  })
})
