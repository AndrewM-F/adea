// The provider keys an operator saved on a server: kept sealed on this machine.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { opaqueId } from '../shell/src/pi-device/local-credentials'
import {
  createMachineProviderKeys,
  type MachineProviderKeys,
} from '../shell/src/pi-device/machine-provider-keys'

const SECRET = 'sk-machine-0123456789abcdef'
const OTHER_SECRET = 'sk-machine-fedcba9876543210'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function store(key = Buffer.alloc(32, 4)): { keys: MachineProviderKeys; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'machine-keys-'))
  directories.push(directory)
  const path = join(directory, 'machine-provider-keys.json')
  return {
    path,
    keys: createMachineProviderKeys({
      path,
      key: () => key,
      newId: () => opaqueId('crd', Date.now()),
    }),
  }
}

const add = (keys: MachineProviderKeys, provider = 'openai', secret = SECRET) =>
  keys.create({
    provider,
    connectorRef: `connector:${provider}`,
    secret,
    idempotencyKey: `create-${provider}-0123456789`,
  })

describe('machine provider key store', () => {
  test('keeps keys sealed and lists metadata only', () => {
    const { keys, path } = store()
    const created = add(keys)
    expect(created).toMatchObject({
      provider: 'openai',
      connectorRef: 'connector:openai',
      revision: 1,
    })
    expect(JSON.stringify(keys.list())).not.toContain(SECRET)
    expect(readFileSync(path, 'utf8')).not.toContain(SECRET)
    expect(readFileSync(path, 'utf8')).not.toContain('openai')
  })

  test('a retried create answers the first one; a second key of one name is refused', () => {
    const { keys } = store()
    const first = add(keys)
    expect(add(keys)).toEqual(first)
    expect(() =>
      keys.create({
        provider: 'openai',
        connectorRef: 'connector:openai',
        secret: OTHER_SECRET,
        idempotencyKey: 'another-create-0123456789',
      })
    ).toThrow('CONNECTOR_REF_IN_USE')
  })

  test('rotate checks the revision; revoke removes the key', () => {
    const { keys } = store()
    const created = add(keys)
    expect(() =>
      keys.rotate(created.credentialId, {
        expectedRevision: 2,
        secret: OTHER_SECRET,
        idempotencyKey: 'rotate-0123456789abc',
      })
    ).toThrow('REVISION_CONFLICT')
    const rotated = keys.rotate(created.credentialId, {
      expectedRevision: 1,
      secret: OTHER_SECRET,
      idempotencyKey: 'rotate-0123456789abc',
    })
    expect(rotated.revision).toBe(2)
    expect(keys.secrets()[0]!.secret).toBe(OTHER_SECRET)
    keys.revoke(created.credentialId)
    expect(keys.list()).toEqual([])
  })

  test('a file sealed under another key does not open', () => {
    const { keys, path } = store()
    add(keys)
    const other = createMachineProviderKeys({
      path,
      key: () => Buffer.alloc(32, 5),
      newId: () => opaqueId('crd', Date.now()),
    })
    expect(() => other.list()).toThrow('machine_keys_unreadable')
    writeFileSync(path, '{"v":1}')
    const broken = createMachineProviderKeys({
      path,
      key: () => Buffer.alloc(32, 4),
      newId: () => opaqueId('crd', Date.now()),
    })
    expect(() => broken.list()).toThrow('machine_keys_unreadable')
  })
})
