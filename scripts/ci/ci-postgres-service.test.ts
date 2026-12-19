import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { createConnection } from 'node:net'

import { forwardLoopbackEffect, mainEffect } from './ci-postgres-service.ts'

test('the job-local forwarder closes its listener when the owning scope ends', async () => {
  const listener = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* forwardLoopbackEffect(0, '127.0.0.1')
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
        expect(address.address).toBe('127.0.0.1')
        return { server, port: address.port }
      })
    )
  )
  expect(listener.server.listening).toBe(false)
  await expect(
    new Promise<void>((resolve, reject) => {
      const client = createConnection({ host: '127.0.0.1', port: listener.port }, () => {
        client.destroy()
        resolve()
      })
      client.once('error', reject)
    })
  ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
})

test('the service CLI rejects a command with missing required arguments', async () => {
  await expect(Effect.runPromise(mainEffect(['certificate', '5432']))).rejects.toThrow('Usage:')
})
