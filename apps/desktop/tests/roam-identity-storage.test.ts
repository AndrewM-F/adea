import assert from 'node:assert/strict'
import { setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createSecretsKeychainPort,
  createMemoryKeychainPort,
  createSystemKeychainPort,
} from '../shell/src/desktop-auth-store'
import { isolatedCredentialServiceName } from '../shell/src/desktop-profile'
import {
  classifySecurityFailure,
  KeychainAccessError,
  type BunSecretsApi,
  type SecurityCommandRunner,
} from '../shell/src/dev-runtime/vault'
import { ROAM_NATIVE_SIGN_IN_ACCOUNT } from '../shell/src/pi-device/roam-identity-binding'
import {
  createRoamHandoffFence,
  type RoamHandoffState,
} from '../shell/src/pi-device/roam-identity-fence'
import {
  openOwnedLocalRoamIdentityBinding,
  openPlatformRoamIdentityBinding,
  openSelectedLocalRoamIdentityBinding,
  ROAM_NATIVE_SIGN_IN_SERVICE,
} from '../shell/src/pi-device/roam-identity-storage'

// Each folder proof on Windows starts system tools, which takes longer than the default allows.
setDefaultTimeout(60_000)

const person = { personId: 'native-person', signInId: 'native-sign-in', owner: false }
const scope = { accountId: 'local-account', workspaceId: 'workspace', runtimeNodeId: 'device' }
const host = { instanceId: 'local-roam-instance', generation: '1', port: 20210, scope }
const options = {
  currentHost: () => host,
  ensureEligible: async () => {},
  verifyNative: async () => person,
}
const signal = () => new AbortController().signal
const memoryFence = () => {
  let state: RoamHandoffState | undefined
  return {
    read: () => state,
    write: (next: RoamHandoffState) => {
      state = next
    },
  }
}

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

  const fence = memoryFence()
  const first = await openPlatformRoamIdentityBinding(options, open, () => fence)
  assert.ok(first)
  assert.equal((await first.bind('synthetic-credential', signal())).kind, 'available')
  assert.equal(records.size, 1)
  const reopened = await openPlatformRoamIdentityBinding(options, open, () => fence)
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
    async () => port,
    memoryFence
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

test('owned local identity re-observes the selected host before and after native reads', async () => {
  let selected: typeof host | undefined = host
  let observed: typeof host | undefined = host
  let unavailableOwner = false
  let verified = 0
  const keychain = { ...createMemoryKeychainPort(), problem: null }
  const gate = await openOwnedLocalRoamIdentityBinding(
    {
      host: {
        currentHost: () => selected,
        refresh: async () => {
          if (unavailableOwner) throw new Error('owner unavailable')
          selected = observed
          return observed
        },
      },
      identity: {
        assertCommandScope: (commandScope) => assert.deepEqual(commandScope, scope),
        assertLocalNodeEligible: () => {},
        onBindingChanged: () => () => {},
      },
      verifyNative: async () => {
        verified++
        return person
      },
    },
    async () => keychain,
    memoryFence
  )
  assert.ok(gate)
  const absent = { kind: 'unavailable' }
  observed = undefined
  assert.deepEqual(await gate.bind('synthetic-credential', signal()), absent)
  assert.equal(verified, 0)
  selected = host
  observed = host
  assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'available')
  assert.equal(verified, 1)
  observed = { ...host, generation: '2' }
  assert.deepEqual(
    await gate.read(signal(), async () => assert.fail('stale cached selection dispatched')),
    absent
  )
  // A running replacement of the same instance can reuse the mapping only
  // through a fresh read and same-link verification. A further replacement
  // while that native read is outstanding invalidates the result.
  assert.deepEqual(
    await gate.read(signal(), async (actual) => {
      assert.equal(actual.generation, '2')
      observed = { ...host, generation: '3' }
      return { identity: person, value: 'superseded' }
    }),
    absent
  )
  assert.deepEqual(
    await gate.read(signal(), async (actual) => ({ identity: person, value: actual.generation })),
    { kind: 'available', value: '3' }
  )
  unavailableOwner = true
  assert.deepEqual(await gate.read(signal(), async () => assert.fail('owner failed')), absent)
  gate.dispose()
})

test('a local host lost during durable handoff never accepts the staged mapping', async () => {
  const memory = createMemoryKeychainPort()
  let observed: typeof host | undefined = host
  const keychain = {
    ...memory,
    problem: null,
    set: (account: string, value: string) => {
      memory.set(account, value)
      observed = undefined
    },
  }
  const gate = await openOwnedLocalRoamIdentityBinding(
    {
      host: { currentHost: () => host, refresh: async () => observed },
      identity: {
        assertCommandScope: (commandScope) => assert.deepEqual(commandScope, scope),
        assertLocalNodeEligible: () => {},
        onBindingChanged: () => () => {},
      },
      verifyNative: async () => person,
    },
    async () => keychain,
    memoryFence
  )
  assert.ok(gate)
  assert.deepEqual(await gate.bind('synthetic-credential', signal()), { kind: 'unavailable' })
  assert.equal(memory.get(ROAM_NATIVE_SIGN_IN_ACCOUNT), undefined)
  observed = host
  assert.deepEqual(
    await gate.read(signal(), async () => assert.fail('abandoned mapping dispatched')),
    { kind: 'unavailable' }
  )
  gate.dispose()
})

// The child receives only the fake keychain record through stdin. No real
// OS store, credentials, sign-in links or installed profile are read.
function readInFreshProcess(dataDir: string, syntheticRecord: string) {
  const modules = join(import.meta.dir, '../shell/src/pi-device')
  const script = `
    import { readFileSync } from 'node:fs';
    import { createRoamIdentityBinding } from ${JSON.stringify(join(modules, 'roam-identity-binding.ts'))};
    import { createRoamHandoffFence } from ${JSON.stringify(join(modules, 'roam-identity-fence.ts'))};
    const raw = readFileSync(0, 'utf8');
    const gate = createRoamIdentityBinding({
      keychain: { get: () => raw, set: () => {}, delete: () => {} },
      fence: createRoamHandoffFence(${JSON.stringify(dataDir)}),
      currentHost: () => (${JSON.stringify(host)}),
      ensureEligible: async () => {},
      verifyNative: async () => (${JSON.stringify(person)}),
    });
    let dispatched = false;
    const result = await gate.read(AbortSignal.timeout(2000), async () => {
      dispatched = true;
      return { identity: ${JSON.stringify(person)}, value: true };
    });
    process.stdout.write(JSON.stringify({ kind: result.kind, dispatched }));
  `
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    input: syntheticRecord,
    timeout: 5000,
    env: { PATH: process.env.PATH ?? '' },
  })
  assert.equal(result.status, 0, 'isolated marker subprocess failed')
  return JSON.parse(result.stdout) as { kind: string; dispatched: boolean }
}

test('interrupted fake-keychain writes and clears remain denied after actual process restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'roam-handoff-'))
  try {
    let eligible = true
    let loseEligibilityAfterWrite = true
    let denyDelete = true
    let stored: string | null = null
    const secrets: BunSecretsApi = {
      get: async () => stored,
      set: async ({ value }) => {
        stored = value
        if (loseEligibilityAfterWrite) eligible = false
      },
      delete: async () => {
        if (denyDelete) throw new Error('fixture cleanup unavailable')
        stored = null
        return true
      },
    }
    const open = () =>
      openPlatformRoamIdentityBinding(
        {
          ...options,
          ensureEligible: async () => {
            if (!eligible) throw new Error('fixture authority unavailable')
          },
        },
        (config) => createSecretsKeychainPort({ ...config, secrets }),
        () => createRoamHandoffFence(dataDir)
      )
    const absent = { kind: 'unavailable', dispatched: false }
    const initial = await open()
    assert.ok(initial)
    assert.equal((await initial.bind('synthetic-credential', signal())).kind, 'unavailable')
    const rejected = String(stored)
    assert.ok(stored, 'fixture retains the failed handoff in the fake OS slot')
    const markerPath = join(dataDir, 'roam-identity', 'handoff-v1.json')
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    assert.equal(marker.kind, 'pending')
    assert.deepEqual(Object.keys(marker).toSorted(), ['attempt', 'kind'])
    assert.deepEqual(readInFreshProcess(dataDir, rejected), absent)

    eligible = true
    loseEligibilityAfterWrite = false
    denyDelete = false
    const reopened = await open()
    assert.ok(reopened)
    assert.deepEqual(
      await reopened.read(signal(), async () => assert.fail('rejected handoff dispatched')),
      { kind: 'unavailable' }
    )
    assert.equal((await reopened.bind('fresh-synthetic-credential', signal())).kind, 'available')
    const committed = String(stored)
    assert.deepEqual(readInFreshProcess(dataDir, committed), {
      kind: 'available',
      dispatched: true,
    })
    assert.deepEqual(readInFreshProcess(dataDir, rejected), absent)

    denyDelete = true
    assert.equal(await reopened.clear(), false)
    assert.equal(String(stored), committed)
    assert.deepEqual(readInFreshProcess(dataDir, committed), absent)
    const recovered = await open()
    assert.ok(recovered)
    denyDelete = false
    assert.equal(await recovered.clear(), true)
    assert.equal(stored, null)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a missing, malformed or foreign marker never admits a fake slot and cannot write through a symlink', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'roam-handoff-'))
  try {
    const port = { ...createMemoryKeychainPort(), problem: null }
    const fence = createRoamHandoffFence(dataDir)
    const gate = await openPlatformRoamIdentityBinding(
      options,
      async () => port,
      () => fence
    )
    assert.ok(gate)
    assert.equal((await gate.bind('synthetic-credential', signal())).kind, 'available')
    const absent = { kind: 'unavailable' }
    const denied = () => gate.read(signal(), async () => assert.fail('marker must refuse'))
    const markerPath = join(dataDir, 'roam-identity', 'handoff-v1.json')
    const marker = readFileSync(markerPath, 'utf8')
    rmSync(markerPath)
    assert.deepEqual(await denied(), absent)
    writeFileSync(markerPath, 'malformed', { mode: 0o600 })
    assert.deepEqual(await denied(), absent)
    // roam-private-directory.test.ts opens a real access list there; making a link needs a privilege.
    if (process.platform === 'win32') return
    writeFileSync(markerPath, marker)
    chmodSync(markerPath, 0o644)
    assert.deepEqual(await denied(), absent)
    rmSync(markerPath)
    const sibling = join(dataDir, 'untouched')
    mkdirSync(sibling, { mode: 0o700 })
    const foreignFence = createRoamHandoffFence(sibling)
    foreignFence.write({ kind: 'cleared' })
    const foreignMarker = join(sibling, 'roam-identity', 'handoff-v1.json')
    symlinkSync(foreignMarker, markerPath)
    assert.deepEqual(await denied(), absent)
    assert.equal(await gate.clear(), false)
    assert.equal(readFileSync(foreignMarker, 'utf8'), '{"kind":"cleared"}')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// A stand-in for `/usr/bin/security` as it answers outside a login session: the default keychain
// is the System keychain, which reads as empty and refuses writes; a named keychain works.
function securityOutsideLogin() {
  const items = new Map<string, string>()
  const state = { refuseDelete: false }
  const fail = (exitCode: number, stderr: string): never => {
    const { reason, message } = classifySecurityFailure({ exitCode, stderr })
    throw new KeychainAccessError(reason, message, exitCode)
  }
  const run: SecurityCommandRunner = (args) => {
    const last = args.at(-1)
    const named = last?.endsWith('.keychain-db') ? last : undefined
    const key = [named, args[args.indexOf('-s') + 1], args[args.indexOf('-a') + 1]].join('|')
    if (args[0] === 'add-generic-password') {
      if (!named)
        fail(
          195,
          'security: SecKeychainItemCreateFromContent (<default>): Write permissions error.'
        )
      items.set(key, args[args.indexOf('-w') + 1]!)
      return Buffer.alloc(0)
    }
    const value = items.get(key)
    if (value === undefined)
      return fail(44, 'security: The specified item could not be found in the keychain.')
    if (args[0] === 'find-generic-password') return Buffer.from(`${value}\n`)
    if (state.refuseDelete) fail(195, 'security: SecKeychainItemDelete: Write permissions error.')
    items.delete(key)
    return Buffer.alloc(0)
  }
  return { items, state, run }
}

test('a Mac process with no keychain of its own refuses a sign-in and leaves nothing admitted', async () => {
  const security = securityOutsideLogin()
  const fence = memoryFence()
  const reasons: unknown[] = []
  const open = async (config?: { service?: string }) => {
    const port = createSystemKeychainPort({ ...config, runSecurity: security.run })
    return {
      ...port,
      problem: null,
      set: (account: string, value: string) => {
        try {
          port.set(account, value)
        } catch (error) {
          reasons.push((error as Error).message)
          throw error
        }
      },
    }
  }
  const binding = await openPlatformRoamIdentityBinding(options, open, () => fence)
  assert.ok(binding)
  assert.equal((await binding.bind('synthetic-credential', signal())).kind, 'unavailable')
  assert.deepEqual(reasons, ['credential store unavailable (no_writable_keychain)'])
  assert.equal(security.items.size, 0)
  assert.equal(fence.read()?.kind, 'pending')
  let dispatched = false
  const reopened = await openPlatformRoamIdentityBinding(options, open, () => fence)
  const read = await reopened!.read(signal(), async () => {
    dispatched = true
    return undefined
  })
  assert.equal(read.kind, 'unavailable')
  assert.equal(dispatched, false)
})

test('a named Mac keychain keeps the sign-in across opens and refuses it after an interrupted removal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-roam-keychain-'))
  try {
    const keychain = join(dir, 'job.keychain-db')
    writeFileSync(keychain, '')
    const security = securityOutsideLogin()
    const fence = memoryFence()
    const open = async () => {
      const binding = await openPlatformRoamIdentityBinding(
        options,
        async (config) =>
          Object.assign(
            createSystemKeychainPort({ ...config, keychain, runSecurity: security.run }),
            { problem: null }
          ),
        () => fence
      )
      assert.ok(binding)
      return binding
    }
    const read = async () =>
      (await (await open()).read(signal(), async () => ({ identity: person, value: true }))).kind

    assert.equal((await (await open()).bind('synthetic-credential', signal())).kind, 'available')
    assert.equal(await read(), 'available')

    security.state.refuseDelete = true
    assert.equal(await (await open()).clear(), false)
    assert.equal(security.items.size, 1)
    assert.equal(await read(), 'unavailable')

    security.state.refuseDelete = false
    assert.equal(await (await open()).clear(), true)
    assert.equal(security.items.size, 0)
    assert.equal(await read(), 'unavailable')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
