// The address Cloudflare reports for a caller, through the real hand-over to a RequestRunner object
// in workerd. The attempt limits of /api/auth/* count by it, inside the object.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Miniflare } from 'miniflare'

const entry = `
import { DurableObject } from 'cloudflare:workers'
import { runInRunner, serveOnRunner, servedByRunner } from './src/server/request-runner'

const answer = async (request) =>
  Response.json({
    address: request.headers.get('cf-connecting-ip'),
    body: await request.text(),
    inRunner: servedByRunner(),
  })

export class RequestRunner extends DurableObject {
  fetch(request) {
    const runner = { name: this.ctx.id.name, version: undefined, count: { add: () => null } }
    return runInRunner(runner, () => answer(request))
  }
}

export default {
  async fetch(request, env) {
    const served = await serveOnRunner(request, env.REQUEST_RUNNER)
    return served instanceof Response ? served : answer(served)
  },
}
`

let worker: Miniflare
let origin: URL

beforeAll(async () => {
  const entrypoint = join(import.meta.dir, '../request-runner-address-entry.ts')
  const built = await Bun.build({
    entrypoints: [entrypoint],
    external: ['cloudflare:workers', 'node:*'],
    files: { [entrypoint]: entry },
    format: 'esm',
    target: 'browser',
  })
  const contents = await built.outputs[0]!.text()
  worker = new Miniflare({
    host: '127.0.0.1',
    workers: [
      {
        config: {
          name: 'request-runner-address',
          compatibilityDate: '2026-08-01',
          compatibilityFlags: ['nodejs_compat'],
          env: {
            REQUEST_RUNNER: {
              type: 'durable-object',
              worker: 'request-runner-address',
              exportName: 'RequestRunner',
            },
          },
          exports: { RequestRunner: { type: 'durable-object', storage: 'sqlite' } },
          manifest: {
            mainModule: 'worker.js',
            modulesRoot: import.meta.dir,
            modules: { 'worker.js': { type: 'esm', contents } },
          },
        },
      },
    ],
  })
  origin = await worker.ready
}, 60_000)

afterAll(() => worker?.dispose())

describe('the caller address in a RequestRunner object', () => {
  test('arrives with a read, a copied write and a streamed write', async () => {
    const url = new URL('/api/auth/sign-in/email', origin)
    const streamed = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed'))
        controller.close()
      },
    })
    const answers = await Promise.all(
      [
        fetch(url),
        fetch(url, { body: 'copied', method: 'POST' }),
        fetch(url, { body: streamed, method: 'POST' }),
      ].map(async (response) => (await response).json())
    )
    const address = expect.stringMatching(/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/u)
    expect(answers).toEqual([
      { address, body: '', inRunner: true },
      { address, body: 'copied', inRunner: true },
      { address, body: 'streamed', inRunner: true },
    ])
  }, 60_000)
})
