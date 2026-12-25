import { expect, test } from 'bun:test'
import { createCipheriv } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PEER_DEV_IN_FLIGHT_PER_PEER } from '../../../packages/types/src/peer-dev'
import { createDirectMachines } from '../shell/src/pi-device/direct-machines'

const key = Buffer.alloc(32, 7)

function legacyV1File(checkedAt?: string) {
  // Version 1 always wrote a 12-byte IV and full 16-byte tag; keep its serialized shape.
  const iv = Buffer.alloc(12, 3)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  const data = Buffer.concat([
    cipher.update(
      JSON.stringify([
        {
          id: 'fixture',
          name: 'Fixture',
          pairedAt: '2026-01-01T00:00:00.000Z',
          machineCode: 'fixture-machine',
          sessionCode: 'fixture-session',
          state: 'reachable',
          ...(checkedAt ? { checkedAt } : {}),
          record: { addresses: ['192.168.1.4:8080'] },
        },
      ]),
      'utf8'
    ),
    cipher.final(),
  ])
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}

function withStore(
  file: unknown,
  check: (store: ReturnType<typeof createDirectMachines>) => void,
  now = () => new Date()
) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-direct-store-'))
  try {
    const path = join(dir, 'paired.json')
    writeFileSync(path, JSON.stringify(file))
    check(createDirectMachines({ path, key: () => key, now }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('reads the existing version 1 sealed file format', () => {
  withStore(legacyV1File(), (store) => {
    expect(store.list()).toEqual([
      {
        id: 'fixture',
        name: 'Fixture',
        pairedAt: '2026-01-01T00:00:00.000Z',
        machineCode: 'fixture-machine',
        sessionCode: 'fixture-session',
        state: 'paired',
        addresses: ['192.168.1.4:8080'],
      },
    ])
  })
})

test('a saved reachable check expires and a future check does not count', () => {
  const checkedAt = '2026-01-01T00:00:30.000Z'
  let time = Date.parse(checkedAt)
  withStore(
    legacyV1File(checkedAt),
    (store) => {
      expect(store.list()[0]).toMatchObject({ state: 'reachable', checkedAt })
      time += 30_000
      expect(store.list()[0]).toMatchObject({ state: 'paired', checkedAt })
      time = Date.parse(checkedAt) - 1
      expect(store.list()[0]).toMatchObject({ state: 'paired', checkedAt })
    },
    () => new Date(time)
  )
})

test('rejects malformed version 1 store envelopes with the existing safe error', () => {
  const valid = legacyV1File()
  for (const change of [
    { iv: 'bad' },
    { iv: valid.iv + '!' },
    { tag: null },
    { tag: valid.tag + '!' },
    { tag: '' },
  ]) {
    withStore({ ...valid, ...change }, (store) => {
      expect(() => store.list()).toThrow(
        expect.objectContaining({
          code: 'store_corrupt',
          message: 'the paired machines file cannot be read',
        })
      )
    })
  }
})

test('requests waiting for room are sent when the machine is found at a new address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-direct-store-'))
  try {
    const path = join(dir, 'paired.json')
    writeFileSync(path, JSON.stringify(legacyV1File()))
    const moved = '192.168.1.9:8080'
    const release = Promise.withResolvers<void>()
    const session = {
      dev: async () => {
        await release.promise
        return { status: 200, body: {} }
      },
      checkDiscoveredRoutes: async () => moved,
      connection: () => ({}),
    }
    const store = createDirectMachines({
      path,
      key: () => key,
      openSession: (async () => session) as never,
    })
    // One more than the machine lets this app have open at once.
    const answers = Array.from({ length: PEER_DEV_IN_FLIGHT_PER_PEER + 1 }, () =>
      store.peerDev('fixture', { v: 1, operation: 'peer.hello', body: {} })
    )
    expect(await store.check('fixture', () => [moved])).toMatchObject({
      addresses: [moved, '192.168.1.4:8080'],
    })
    release.resolve()
    expect((await Promise.all(answers)).map((answer) => answer.kind)).toEqual(
      answers.map(() => 'answered')
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
