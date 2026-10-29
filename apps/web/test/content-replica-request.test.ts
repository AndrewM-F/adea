import { describe, expect, test } from 'bun:test'

import {
  CONTENT_REPLICA_MAX_REQUEST_BYTES,
  readContentReplicaRequest,
} from '../src/server/content-replica-body'
import { parseContentReplicaUpsertInput } from '../src/server/content-replica-input'
import { classifyContentReplicaError } from '../src/server/content-replica-error-classification'

const base = {
  availability: 'available',
  ciphertext: 'ZW5jcnlwdGVkLWJvZHktd2l0aC10YWc',
  digestSha256: 'a'.repeat(64),
  nonce: 'A'.repeat(16),
  replicaKind: 'local_authority',
  revision: 1,
  schemaVersion: 1,
}

describe('ContentReplica request boundary', () => {
  test('accepts opaque authority ciphertext and rejects plaintext-shaped fields', () => {
    expect(parseContentReplicaUpsertInput(base)).toEqual(base)
    for (const forbidden of ['content', 'databasePath', 'masterKey', 'plaintext'])
      expect(parseContentReplicaUpsertInput({ ...base, [forbidden]: 'canary' })).toBeNull()
  })

  test('requires an epoch for E2E replicas and forbids it for authority replicas', () => {
    const keyEpochId = '10000000-0000-4000-8000-000000000001'
    expect(
      parseContentReplicaUpsertInput({ ...base, keyEpochId, replicaKind: 'agent_hq_e2ee_sync' })
    ).toMatchObject({ keyEpochId, replicaKind: 'agent_hq_e2ee_sync' })
    expect(
      parseContentReplicaUpsertInput({ ...base, keyEpochId, replicaKind: 'local_authority' })
    ).toBeNull()
    expect(
      parseContentReplicaUpsertInput({ ...base, replicaKind: 'agent_hq_e2ee_sync' })
    ).toBeNull()
  })

  test('rejects malformed nonce, digest, canonical encoding, and unbounded ciphertext', () => {
    expect(parseContentReplicaUpsertInput({ ...base, nonce: 'short' })).toBeNull()
    expect(parseContentReplicaUpsertInput({ ...base, digestSha256: 'not-a-digest' })).toBeNull()
    expect(parseContentReplicaUpsertInput({ ...base, ciphertext: 'contains plaintext' })).toBeNull()
    expect(parseContentReplicaUpsertInput({ ...base, ciphertext: 'A' })).toBeNull()
    expect(parseContentReplicaUpsertInput({ ...base, ciphertext: `${'A'.repeat(21)}B` })).toBeNull()
    expect(
      parseContentReplicaUpsertInput({ ...base, ciphertext: 'A'.repeat(10 * 1024 * 1024) })
    ).toBeNull()
    expect(
      parseContentReplicaUpsertInput({
        ...base,
        ciphertext: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64url'),
      })
    ).toBeNull()
  })

  test('bounds the complete request before JSON parsing', async () => {
    const oversized = new Request('https://example.test', {
      body: JSON.stringify({ ...base, ciphertext: 'A'.repeat(CONTENT_REPLICA_MAX_REQUEST_BYTES) }),
      method: 'POST',
    })
    await expect(readContentReplicaRequest(oversized)).resolves.toBeNull()
    const declaredOversized = new Request('https://example.test', {
      body: JSON.stringify(base),
      headers: { 'content-length': String(CONTENT_REPLICA_MAX_REQUEST_BYTES + 1) },
      method: 'POST',
    })
    await expect(readContentReplicaRequest(declaredOversized)).resolves.toBeNull()
  })

  test('classifies infrastructure errors as retryable instead of invalid requests', () => {
    expect(classifyContentReplicaError(new Error('database unavailable'))).toBe('retryable')
    expect(classifyContentReplicaError(new Error('serialization conflict'))).toBe('retryable')
    expect(classifyContentReplicaError(new Error('Content replica digest conflict'))).toBe(
      'conflict'
    )
    expect(classifyContentReplicaError(new Error('Content replica unavailable'))).toBe(
      'unavailable'
    )
    expect(classifyContentReplicaError(new Error('Content replica metadata invalid'))).toBe(
      'invalid'
    )
  })
})

test('a failed request stream is refused rather than escaping the handler', async () => {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error('connection reset'))
    },
  })
  const request = new Request('http://localhost/replicas', {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit)
  await expect(readContentReplicaRequest(request)).resolves.toBeNull()
})

test('aborting a stalled replica body cancels its reader', async () => {
  const abort = new AbortController()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    },
  })
  const request = new Request('http://localhost/replicas', {
    method: 'POST',
    body,
    signal: abort.signal,
    duplex: 'half',
  } as RequestInit)
  const pending = readContentReplicaRequest(request)
  abort.abort()
  const result = await Promise.race([
    pending,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
  ])
  expect(result).toBeNull()
  expect(cancelled).toBe(true)
})

test('a partial HTTP upload disconnected by the client settles without storage work', async () => {
  const { createConnection } = await import('node:net')
  let finish!: (value: unknown) => void
  const settled = new Promise<unknown>((resolve) => {
    finish = resolve
  })
  let started!: () => void
  const reading = new Promise<void>((resolve) => {
    started = resolve
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      started()
      try {
        finish(await readContentReplicaRequest(request))
      } catch (error) {
        finish(error)
      }
      return new Response(null, { status: 400 })
    },
  })
  const socket = createConnection({ host: '127.0.0.1', port: server.port! })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write('POST /replicas HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{')
    await reading
    socket.destroy()
    const result = await Promise.race([
      settled,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ])
    expect(result).toBeNull()
  } finally {
    socket.destroy()
    server.stop(true)
  }
})

test('an oversized replica body is refused even if cancellation stalls', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(CONTENT_REPLICA_MAX_REQUEST_BYTES + 1))
      },
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    },
    { highWaterMark: 0 }
  )
  const input = new Request('http://localhost', {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit)
  const result = await Promise.race([
    readContentReplicaRequest(input),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
  ])
  expect(result).toBeNull()
  expect(cancelled).toBe(true)
})
