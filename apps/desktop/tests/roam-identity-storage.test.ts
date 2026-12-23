import assert from 'node:assert/strict'
import { test } from 'bun:test'

import {
  createSecretsKeychainPort,
  createMemoryKeychainPort,
} from '../shell/src/desktop-auth-store'
import { isolatedCredentialServiceName } from '../shell/src/desktop-profile'
import type { BunSecretsApi } from '../shell/src/dev-runtime/vault'
import { ROAM_NATIVE_SIGN_IN_ACCOUNT } from '../shell/src/pi-device/roam-identity-binding'
import {
  openPlatformRoamIdentityBinding,
  openSelectedLocalRoamIdentityBinding,
  ROAM_NATIVE_SIGN_IN_SERVICE,
} from '../shell/src/pi-device/roam-identity-storage'

const person = { personId: 'native-person', signInId: 'native-sign-in', owner: false }
const scope = { accountId: 'local-account', workspaceId: 'workspace', runtimeNodeId: 'device' }
const host = { instanceId: 'local-roam-instance', generation: '1', port: 20210, scope }
const options = {
  currentHost: () => host,
  ensureEligible: async () => {},
  verifyNative: async () => person,
}
const signal = () => new AbortController().signal

test('platform opener declares only the native sign-in slot and reuses durable keychain reads', async () => {
  const records = new Map<string, string>()
  const secretKey = (item: { service: string; name: string }) => `${item.service}:${item.name}`
  const secrets: BunSecretsApi = {
    get: async (item) => records.get(secretKey(item)) ?? null,
    set: async (item) => {
      records.set(secretKey(item), item.value)
    },
    delete: async (item) => records.delete(secretKey(item)),
  }
  const open = async (config?: { service?: string; accounts?: readonly string[] }) => {
    assert.equal(config?.service, ROAM_NATIVE_SIGN_IN_SERVICE)
    assert.deepEqual(config?.accounts, [ROAM_NATIVE_SIGN_IN_ACCOUNT])
    return createSecretsKeychainPort({ ...config, secrets })
  }

  const first = await openPlatformRoamIdentityBinding(options, open)
  assert.ok(first)
  assert.equal((await first.bind('synthetic-credential', signal())).kind, 'available')
  assert.equal(records.size, 1)
  const reopened = await openPlatformRoamIdentityBinding(options, open)
  assert.ok(reopened)
  assert.deepEqual(
    await reopened.read(signal(), async (_, token) => {
      assert.equal(token, 'synthetic-credential')
      return { identity: person, value: 'synthetic-result' }
    }),
    { kind: 'available', value: 'synthetic-result' }
  )
  assert.equal(await reopened.clear(), true)
  assert.equal(records.size, 0)
})

test('locked store fails closed and profile/isolated data directory names cannot share slots', async () => {
  const missing = await openPlatformRoamIdentityBinding(options, async () => {
    throw Error('locked')
  })
  assert.equal(missing, undefined)
  const unavailable = await openPlatformRoamIdentityBinding(options, async () => ({
    ...createMemoryKeychainPort(),
    problem: 'keyring_unknown',
  }))
  assert.equal(unavailable, undefined)
  const base = 'com.adea.desktop'
  assert.notEqual(isolatedCredentialServiceName(base, 'fixture'), base)
  assert.notEqual(
    isolatedCredentialServiceName(base, null, { ADEA_DATA_DIR: '/tmp/roam-identity-test' }),
    base
  )
})

test('selected local composition uses desktop scope and invalidates ABA, including dispose', async () => {
  let active = scope
  let eligible = true
  let selected: typeof host | undefined = host
  let listener: (() => void) | undefined
  const port = { ...createMemoryKeychainPort(), problem: null }
  const binding = await openSelectedLocalRoamIdentityBinding(
    {
      currentHost: () => selected,
      identity: {
        assertCommandScope: (commandScope) => assert.deepEqual(commandScope, active),
        assertLocalNodeEligible: () => {
          if (!eligible) throw new Error('not a local eligible node')
        },
        onBindingChanged: (notify) => {
          listener = () => notify('selected')
          return () => {
            listener = undefined
          }
        },
      },
      verifyNative: async (actual) => {
        assert.equal(actual.generation, host.generation)
        return person
      },
    },
    async () => port
  )
  assert.ok(binding)
  const gate = binding
  const unavailable = { kind: 'unavailable' }
  async function denied() {
    assert.deepEqual(
      await gate.read(signal(), async () => assert.fail('denied native read')),
      unavailable
    )
  }
  selected = { ...host, scope: { ...scope, runtimeNodeId: 'foreign-device' } }
  assert.deepEqual(await binding.bind('synthetic-credential', signal()), unavailable)
  selected = host
  assert.equal((await binding.bind('synthetic-credential', signal())).kind, 'available')
  eligible = false
  await denied()
  eligible = true
  active = { ...scope, workspaceId: 'foreign-workspace' }
  await denied()
  active = scope
  assert.deepEqual(
    await binding.read(signal(), async () => {
      active = { ...scope, workspaceId: 'other-workspace' }
      listener?.()
      active = scope
      listener?.()
      return { identity: person, value: 'stale' }
    }),
    unavailable
  )
  assert.deepEqual(
    await binding.read(signal(), async () => ({ identity: person, value: 'current' })),
    { kind: 'available', value: 'current' }
  )
  selected = undefined
  await denied()
  selected = host
  assert.deepEqual(
    await binding.read(signal(), async () => {
      binding.dispose()
      return { identity: person, value: 'disposed' }
    }),
    unavailable
  )
  assert.equal(listener, undefined)
  await denied()
  assert.equal(await binding.clear(), false)
})
