import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  createRoamIdentityBinding,
  ROAM_NATIVE_SIGN_IN_ACCOUNT,
} from '../shell/src/pi-device/roam-identity-binding'
import type { RoamHandoffFence, RoamHandoffState } from '../shell/src/pi-device/roam-identity-fence'

const memoryFence = (): RoamHandoffFence => {
  let state: RoamHandoffState | undefined
  return {
    read: () => state,
    write: (value) => {
      state = value
    },
  }
}

const scope = {
  accountId: 'local-account',
  workspaceId: 'local-workspace',
  runtimeNodeId: 'local-device',
}
const host = { instanceId: 'verified-local-instance', generation: '1', port: 20001, scope }
const person = { personId: 'native-person', signInId: 'native-sign-in', owner: false }
const signal = () => new AbortController().signal
const unavailable = (result: unknown) => assert.deepEqual(result, { kind: 'unavailable' })
const fixture = () => {
  let current = host
  let credential: string | undefined
  let eligible = true
  const gate = createRoamIdentityBinding({
    fence: memoryFence(),
    keychain: {
      get: (account) => {
        assert.equal(account, ROAM_NATIVE_SIGN_IN_ACCOUNT)
        return credential
      },
      set: (account, value) => {
        assert.equal(account, ROAM_NATIVE_SIGN_IN_ACCOUNT)
        credential = value
      },
      delete: () => {
        credential = undefined
      },
    },
    currentHost: () => current,
    ensureEligible: async () => {
      if (!eligible) throw Error('revoked scope')
    },
    verifyNative: async (_, token) => (token === 'synthetic-credential' ? person : undefined),
  })
  return {
    gate,
    setHost: (h: typeof host) => {
      current = h
    },
    revoke: () => {
      eligible = false
    },
  }
}

test('bound local identity returns data only for same native person and sign-in', async () => {
  const { gate } = fixture()
  unavailable(await gate.read(signal(), async () => assert.fail('unbound read')))
  unavailable(await gate.bind('unverified', signal()))
  assert.deepEqual(await gate.bind('synthetic-credential', signal()), {
    kind: 'available',
    value: person,
  })
  assert.deepEqual(
    await gate.read(signal(), async (_, token) => {
      assert.equal(token, 'synthetic-credential')
      return { identity: person, value: 'data' }
    }),
    { kind: 'available', value: 'data' }
  )
  for (const identity of [
    { ...person, personId: 'foreign' },
    { ...person, signInId: 'rotated' },
  ]) {
    unavailable(await gate.read(signal(), async () => ({ identity, value: 'must not escape' })))
  }
  unavailable(await gate.read(signal(), async () => undefined))
  assert.equal(await gate.clear(), true)
  unavailable(await gate.read(signal(), async () => assert.fail('cleared read')))
})

test('changed instance, workspace, generation, revoked scope and cancellation refuse', async () => {
  const { gate, setHost, revoke } = fixture()
  assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'available')
  for (const different of [
    { ...host, instanceId: 'foreign' },
    { ...host, scope: { ...scope, workspaceId: 'foreign' } },
  ]) {
    setHost(different)
    unavailable(await gate.read(signal(), async () => assert.fail('foreign read')))
  }
  setHost(host)
  unavailable(
    await gate.read(signal(), async () => {
      setHost({ ...host, generation: '2' })
      return { identity: person, value: 'stale' }
    })
  )
  setHost(host)
  unavailable(await gate.read(AbortSignal.abort(), async () => assert.fail('cancelled read')))
  revoke()
  unavailable(await gate.read(signal(), async () => assert.fail('revoked read')))
})

test('logout and same-token rebind during a read still invalidate its generation', async () => {
  const { gate } = fixture()
  assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'available')
  unavailable(
    await gate.read(signal(), async () => {
      assert.equal(await gate.clear(), true)
      assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'available')
      return { identity: person, value: 'invalidated' }
    })
  )
})

test('unavailable keychain or failed durable readback never yields a binding', async () => {
  for (const keychain of [
    {
      get: () => {
        throw Error('locked')
      },
      set: () => {},
      delete: () => {},
    },
    { get: () => undefined, set: () => {}, delete: () => {} },
    {
      get: () => undefined,
      set: () => {},
      delete: () => {},
      flushed: async () => {
        throw Error('unavailable')
      },
    },
  ]) {
    const gate = createRoamIdentityBinding({
      fence: memoryFence(),
      keychain,
      currentHost: () => host,
      ensureEligible: async () => {},
      verifyNative: async () => person,
    })
    assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'unavailable')
    unavailable(await gate.read(signal(), async () => assert.fail('missing credential')))
  }
})

test('cancelled durable handoff does not leave a reusable credential', async () => {
  let value: string | undefined
  const abort = new AbortController()
  const gate = createRoamIdentityBinding({
    fence: memoryFence(),
    keychain: {
      get: () => value,
      set: (_, next) => {
        value = next
        abort.abort()
      },
      delete: () => {
        value = undefined
      },
    },
    currentHost: () => host,
    ensureEligible: async () => {},
    verifyNative: async () => person,
  })
  unavailable(await gate.bind('synthetic-credential', abort.signal))
  assert.equal(value, undefined)
  unavailable(await gate.read(signal(), async () => assert.fail('cancelled handoff reused')))
})

test('eligibility lost during durable write retires the unaccepted handoff', async () => {
  let value: string | undefined
  let eligible = true
  const gate = createRoamIdentityBinding({
    fence: memoryFence(),
    keychain: {
      get: () => value,
      set: (_, next) => {
        value = next
        eligible = false
      },
      delete: () => {
        value = undefined
      },
    },
    currentHost: () => host,
    ensureEligible: async () => {
      if (!eligible) throw new Error('scope unavailable')
    },
    verifyNative: async () => person,
  })
  unavailable(await gate.bind('synthetic-credential', signal()))
  assert.equal(value, undefined)
  eligible = true
  unavailable(await gate.read(signal(), async () => assert.fail('unaccepted handoff reused')))
})

test('an uncertain abandoned write stays closed until the owner rebinds', async () => {
  let value: string | undefined
  let eligible = true
  let abandon = true
  const gate = createRoamIdentityBinding({
    fence: memoryFence(),
    keychain: {
      get: () => value,
      set: (_, next) => {
        value = next
        if (abandon) eligible = false
      },
      delete: () => {
        if (abandon) throw new Error('store unavailable')
        value = undefined
      },
    },
    currentHost: () => host,
    ensureEligible: async () => {
      if (!eligible) throw new Error('scope unavailable')
    },
    verifyNative: async () => person,
  })
  unavailable(await gate.bind('synthetic-credential', signal()))
  assert.ok(value, 'fixture retains an abandoned value after failed removal')
  eligible = true
  unavailable(await gate.read(signal(), async () => assert.fail('uncertain handoff reused')))
  assert.equal(await gate.clear(), false)
  unavailable(await gate.read(signal(), async () => assert.fail('failed clear reopened binding')))
  abandon = false
  assert.equal((await gate.bind('fresh-synthetic-credential', signal())).kind, 'available')
  assert.deepEqual(
    await gate.read(signal(), async (_, proof) => ({
      identity: person,
      value: proof === 'fresh-synthetic-credential',
    })),
    { kind: 'available', value: true }
  )
  assert.equal(await gate.clear(), true)
})
