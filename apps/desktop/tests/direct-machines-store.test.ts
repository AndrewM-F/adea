import { expect, test } from 'bun:test'
import { createCipheriv } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDirectMachines } from '../shell/src/pi-device/direct-machines'

const key = Buffer.alloc(32, 7)

function legacyV1File() {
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

function withStore(file: unknown, check: (store: ReturnType<typeof createDirectMachines>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-direct-store-'))
  try {
    const path = join(dir, 'paired.json')
    writeFileSync(path, JSON.stringify(file))
    check(createDirectMachines({ path, key: () => key }))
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
        state: 'reachable',
        addresses: ['192.168.1.4:8080'],
      },
    ])
  })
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
