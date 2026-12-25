import { afterEach, describe, expect, jest, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CORTANA_ADD_ON_PERMISSIONS,
  cortanaManifestDigest,
  type CortanaAddOnManifest,
  type CortanaReleaseKey,
} from '../shell/src/cortana-add-on/artifact'
import { createCortanaAddOnHost, type CortanaWorkspaceLane } from '../shell/src/cortana-add-on/host'
import type { ComponentCommand } from '../shell/src/supervision/process-adapter'

const ALL_PERMISSIONS = CORTANA_ADD_ON_PERMISSIONS
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cortana-add-on-'))
  roots.push(root)
  return root
}

/** A test release key; the real key belongs to the release lane. */
function releaseSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  const key: CortanaReleaseKey = {
    keyId: 'cortana-release-test',
    publicKey: raw.toString('base64'),
  }
  return { key, privateKey }
}

/** A fake Cortana release signed with a test key (a fresh one unless `signer` is given). */
function fakeRelease(
  overrides: Partial<CortanaAddOnManifest> = {},
  contents: string | Uint8Array = '#!/bin/sh\necho fake cortana\n',
  signer: ReturnType<typeof releaseSigner> = releaseSigner()
) {
  const root = tempRoot()
  const artifactPath = join(root, 'cortana-release')
  writeFileSync(artifactPath, contents)
  const artifactDigest = createHash('sha256').update(readFileSync(artifactPath)).digest('hex')
  const { key, privateKey } = signer
  const manifest: CortanaAddOnManifest = {
    contract_version: 'cortana.addon.v1',
    entry_id: 'adea.addon.cortana',
    product: 'Cortana',
    version: '0.0.0-test',
    artifact_digest: artifactDigest,
    provider_contract_version: 'cortana.provider.v1',
    context_contract_version: 'cortana.context.v1',
    memory_proposal_contract_version: 'cortana.memory-proposal.v1',
    requested_permissions: ALL_PERMISSIONS as CortanaAddOnManifest['requested_permissions'],
    transports: ['direct_local'],
    install_kind: 'managed-data-dir',
    data_location: 'addons/cortana',
    required: false,
    ...overrides,
  }
  const signature = sign(null, Buffer.from(cortanaManifestDigest(manifest)), privateKey)
  return {
    artifactPath,
    key,
    signedManifest: {
      manifest,
      key_id: key.keyId,
      signature: signature.toString('base64'),
    },
  }
}

function fakeAdapter() {
  const live = new Map<number, { pidStartIdentity: string; executableIdentity: string }>()
  const launched: ComponentCommand[] = []
  let nextPid = 4000
  let commands: Record<string, ComponentCommand> = {}
  return {
    launched,
    live,
    factory(registered: Record<string, ComponentCommand>) {
      commands = registered
      return {
        async spawn(spec: { id: string }) {
          const command = commands[spec.id]
          if (!command) throw new Error('no command')
          launched.push(command)
          const pid = ++nextPid
          const identity = {
            pid,
            pidStartIdentity: `start-${pid}`,
            executableIdentity: command.argv[0]!,
          }
          live.set(pid, identity)
          return { identity, processGroup: `pgid-${pid}` }
        },
        async currentIdentity(pid: number) {
          const identity = live.get(pid)
          return identity ? { pid, ...identity, processGroup: `pgid-${pid}` } : null
        },
        async probe() {
          return 'responsive' as const
        },
        async signalIdentity(identity: { pid: number }) {
          live.delete(identity.pid)
        },
      }
    },
  }
}

/** Runs `work` on a fake clock, so the seconds a stop is given to be confirmed pass at once. */
async function waitedOut<T>(work: () => Promise<T>): Promise<T> {
  jest.useFakeTimers()
  try {
    const state = { settled: false }
    const result = work().finally(() => {
      state.settled = true
    })
    while (!state.settled) await jest.advanceTimersByTimeAsync(100)
    return await result
  } finally {
    jest.useRealTimers()
  }
}

const LANE: CortanaWorkspaceLane = {
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  scopeDigest: `sha256:${'a'.repeat(64)}`,
  approvedBy: 'owner-1',
}

function host(
  dataDir: string,
  key: CortanaReleaseKey,
  extra: Partial<Parameters<typeof createCortanaAddOnHost>[0]> = {}
) {
  const adapter = fakeAdapter()
  let tokenCount = 0
  const created = createCortanaAddOnHost({
    dataDir,
    appVersion: '0.112.0',
    port: 47331,
    trustedKeys: [key],
    platform: 'darwin',
    arch: 'arm64',
    adapter: (commands) => adapter.factory(commands),
    now: () => new Date('2026-10-31T12:00:00.123Z'),
    token: () => `token-${++tokenCount}`,
    watchIntervalMs: 60_000,
    ...extra,
  })
  return { host: created, adapter }
}

describe('Cortana update failure safety', () => {
  function releases() {
    const signer = releaseSigner()
    return {
      key: signer.key,
      current: fakeRelease({ version: '1.0.0' }, 'old release', signer),
      next: fakeRelease({ version: '1.1.0' }, 'new release', signer),
    }
  }

  test('an unconfirmed stop preserves the live release and its ownership for retry', async () => {
    const { key, current, next } = releases()
    const processes = fakeAdapter()
    let allowExit = false
    const { host: cortana } = host(tempRoot(), key, {
      adapter: (commands) => {
        const inner = processes.factory(commands)
        return {
          ...inner,
          async signalIdentity(identity) {
            if (allowExit) await inner.signalIdentity(identity)
          },
        }
      },
    })
    try {
      cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
      expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
      const access = cortana.access(LANE.workspaceId)
      const record = readFileSync(cortana.paths.install)
      writeFileSync(join(cortana.paths.store, 'memory.db'), 'live memories')
      expect(
        await waitedOut(() => cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS }))
      ).toEqual({ ok: false, code: 'stop_failed' })
      expect(existsSync(cortana.paths.update)).toBe(false)
      expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(current.artifactPath))
      expect(readFileSync(cortana.paths.install)).toEqual(record)
      expect(readFileSync(join(cortana.paths.store, 'memory.db'), 'utf8')).toBe('live memories')
      expect(cortana.access(LANE.workspaceId)).toEqual(access)
      expect(processes.live.size).toBe(1)
      expect(processes.launched).toHaveLength(1)

      allowExit = true
      expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(
        true
      )
      expect(cortana.installedVersion()).toBe('1.1.0')
      expect(processes.live.size).toBe(1)
      expect(processes.launched).toHaveLength(2)
    } finally {
      allowExit = true
      await cortana.stop()
    }
  }, 15_000)

  test('a journal write failure restarts the unchanged old release on its lanes', async () => {
    const { key, current, next } = releases()
    const processes = fakeAdapter()
    let failJournal = true
    const { host: cortana } = host(tempRoot(), key, {
      adapter: (commands, paths) => {
        const inner = processes.factory(commands)
        return {
          ...inner,
          async signalIdentity(identity) {
            await inner.signalIdentity(identity)
            if (failJournal) {
              // Deterministic write failure, including under root: a directory cannot be written.
              mkdirSync(join(paths.update, `journal.json.${process.pid}.tmp`), { recursive: true })
            }
          },
        }
      },
    })
    try {
      cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
      expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
      writeFileSync(join(cortana.paths.store, 'memory.db'), 'memories')
      const record = readFileSync(cortana.paths.install)
      expect(await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).toEqual({
        ok: false,
        code: 'update_failed',
      })
      expect(cortana.installedVersion()).toBe('1.0.0')
      expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(current.artifactPath))
      expect(readFileSync(cortana.paths.install)).toEqual(record)
      expect(readFileSync(join(cortana.paths.store, 'memory.db'), 'utf8')).toBe('memories')
      expect(existsSync(cortana.paths.update)).toBe(false)
      expect(cortana.mappedLanes()).toEqual([LANE])
      expect(cortana.access(LANE.workspaceId)?.scopeDigest).toBe(LANE.scopeDigest)
      expect(processes.live.size).toBe(1)
      expect(processes.launched).toHaveLength(2)
      failJournal = false
      expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(
        true
      )
    } finally {
      failJournal = false
      await cortana.stop()
    }
  })

  test('journal recovery waits until a retained launch has been stopped', async () => {
    const { key, current, next } = releases()
    const { host: cortana, adapter } = host(tempRoot(), key)
    try {
      cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
      expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
      writeFileSync(join(cortana.paths.store, 'memory.db'), 'live memories')
      mkdirSync(join(cortana.paths.update, 'previous', 'store'), { recursive: true })
      writeFileSync(join(cortana.paths.update, 'previous', 'store', 'memory.db'), 'old snapshot')
      writeFileSync(join(cortana.paths.update, 'journal.json'), '{}')
      for (const operation of [
        () => cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS }),
        () => cortana.activate({ lanes: [LANE] }),
        () => cortana.resume(),
      ]) {
        expect(await operation()).toEqual({ ok: false, code: 'stop_failed' })
        expect(readFileSync(join(cortana.paths.store, 'memory.db'), 'utf8')).toBe('live memories')
        expect(existsSync(join(cortana.paths.update, 'journal.json'))).toBe(true)
        expect(adapter.live.size).toBe(1)
      }
      expect((await cortana.stop()).ok).toBe(true)
      expect((await cortana.resume())?.ok).toBe(true)
      expect(readFileSync(join(cortana.paths.store, 'memory.db'), 'utf8')).toBe('old snapshot')
      expect(existsSync(cortana.paths.update)).toBe(false)
      expect(adapter.live.size).toBe(1)
    } finally {
      await cortana.stop()
    }
  })

  test('other lifecycle operations cannot discard a launch when ownership is unproven', async () => {
    const { key, current } = releases()
    const processes = fakeAdapter()
    let refuse = false
    const { host: cortana } = host(tempRoot(), key, {
      adapter: (commands) => {
        const inner = processes.factory(commands)
        return {
          ...inner,
          async currentIdentity(pid) {
            const identity = await inner.currentIdentity(pid)
            return identity && refuse ? { ...identity, processGroup: 'unproven-group' } : identity
          },
        }
      },
    })
    try {
      cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
      expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
      const access = cortana.access(LANE.workspaceId)
      refuse = true
      for (const operation of [
        () => cortana.activate({ lanes: [LANE] }),
        () => cortana.deactivate(),
        () => cortana.uninstall(),
        () => cortana.stop(),
      ]) {
        expect(await operation()).toEqual({ ok: false, code: 'stop_failed' })
        expect(cortana.access(LANE.workspaceId)).toEqual(access)
        expect(cortana.availability()).toBe('active')
        expect(existsSync(cortana.paths.executable)).toBe(true)
        expect(processes.live.size).toBe(1)
        expect(processes.launched).toHaveLength(1)
      }
    } finally {
      refuse = false
      await cortana.stop()
    }
    expect(processes.live.size).toBe(0)
  })
})

test('an observation started before update cannot restart the replacement', async () => {
  const signer = releaseSigner()
  const current = fakeRelease({ version: '1.0.0' }, 'old release', signer)
  const next = fakeRelease({ version: '1.1.0' }, 'new release', signer)
  const processes = fakeAdapter()
  let holdNext = false
  let releaseObservation: ((value: null) => void) | undefined
  const { host: cortana } = host(tempRoot(), signer.key, {
    adapter: (commands) => {
      const inner = processes.factory(commands)
      return {
        ...inner,
        async currentIdentity(pid) {
          if (holdNext) {
            holdNext = false
            return await new Promise<null>((resolve) => {
              releaseObservation = resolve
            })
          }
          return inner.currentIdentity(pid)
        },
      }
    },
  })
  try {
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    holdNext = true
    const observing = cortana.observe()
    expect(releaseObservation).toBeDefined()
    expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(true)
    expect(processes.live.size).toBe(1)
    releaseObservation!(null)
    await observing
    expect(processes.live.size).toBe(1)
    expect(processes.launched).toHaveLength(2)
  } finally {
    await cortana.stop()
  }
})

test('a signal failure returns stop_failed and preserves ownership', async () => {
  const signer = releaseSigner()
  const current = fakeRelease({ version: '1.0.0' }, 'old release', signer)
  const next = fakeRelease({ version: '1.1.0' }, 'new release', signer)
  const processes = fakeAdapter()
  let failSignal = false
  let observations = 0
  const { host: cortana } = host(tempRoot(), signer.key, {
    watchIntervalMs: 1,
    adapter: (commands) => {
      const inner = processes.factory(commands)
      return {
        ...inner,
        async currentIdentity(pid) {
          observations += 1
          return inner.currentIdentity(pid)
        },
        async signalIdentity(identity) {
          if (failSignal)
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
          await inner.signalIdentity(identity)
        },
      }
    },
  })
  try {
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    const access = cortana.access(LANE.workspaceId)
    failSignal = true
    expect(await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'stop_failed',
    })
    expect(cortana.access(LANE.workspaceId)).toEqual(access)
    expect(processes.live.size).toBe(1)
    expect(existsSync(cortana.paths.update)).toBe(false)
    const before = observations
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (observations > before) break
      await Bun.sleep(5)
    }
    expect(observations).toBeGreaterThan(before)
    failSignal = false
    expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(true)
    expect(processes.live.size).toBe(1)
    expect(processes.launched).toHaveLength(2)
  } finally {
    failSignal = false
    await cortana.stop()
  }
})

test('update waits for an observation restart already spawning before stopping its owner', async () => {
  const signer = releaseSigner()
  const current = fakeRelease({ version: '1.0.0' }, 'old release', signer)
  const next = fakeRelease({ version: '1.1.0' }, 'new release', signer)
  const processes = fakeAdapter()
  let holdSpawn = false
  let releaseSpawn: (() => void) | undefined
  const { host: cortana } = host(tempRoot(), signer.key, {
    adapter: (commands) => {
      const inner = processes.factory(commands)
      return {
        ...inner,
        async spawn(spec) {
          if (holdSpawn) {
            holdSpawn = false
            await new Promise<void>((resolve) => {
              releaseSpawn = resolve
            })
          }
          return inner.spawn(spec)
        },
      }
    },
  })
  try {
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    processes.live.clear()
    holdSpawn = true
    const observing = cortana.observe()
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (releaseSpawn) break
      await Promise.resolve()
    }
    expect(releaseSpawn).toBeDefined()
    const updating = cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })
    await Promise.resolve()
    expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(current.artifactPath))
    releaseSpawn!()
    await observing
    expect((await updating).ok).toBe(true)
    expect(processes.live.size).toBe(1)
    expect(processes.launched).toHaveLength(3)
    expect(cortana.installedVersion()).toBe('1.1.0')
  } finally {
    releaseSpawn?.()
    await cortana.stop()
  }
})

test('update waits for an activation already spawning before stopping its owner', async () => {
  const signer = releaseSigner()
  const current = fakeRelease({ version: '1.0.0' }, 'old release', signer)
  const next = fakeRelease({ version: '1.1.0' }, 'new release', signer)
  const processes = fakeAdapter()
  let holdSpawn = false
  let releaseSpawn: (() => void) | undefined
  const { host: cortana } = host(tempRoot(), signer.key, {
    adapter: (commands) => {
      const inner = processes.factory(commands)
      return {
        ...inner,
        async spawn(spec) {
          if (holdSpawn) {
            holdSpawn = false
            await new Promise<void>((resolve) => {
              releaseSpawn = resolve
            })
          }
          return inner.spawn(spec)
        },
      }
    },
  })
  try {
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    holdSpawn = true
    const activating = cortana.activate({ lanes: [LANE] })
    for (let attempt = 0; attempt < 100; attempt++) {
      if (releaseSpawn) break
      await Promise.resolve()
    }
    expect(releaseSpawn).toBeDefined()
    const updating = cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })
    for (let attempt = 0; attempt < 100; attempt++) await Promise.resolve()
    releaseSpawn!()
    await activating
    await updating
    expect(processes.live.size).toBe(1)
    expect(cortana.installedVersion()).toBe('1.1.0')
  } finally {
    releaseSpawn?.()
    await cortana.stop()
  }
})

test.each(['stop', 'deactivate', 'uninstall', 'activate'] as const)(
  '%s waits for pending activation to finish before changing its owner',
  async (operation) => {
    const signer = releaseSigner()
    const current = fakeRelease({ version: '1.0.0' }, 'old release', signer)
    const processes = fakeAdapter()
    let holdSpawn = true
    let releaseSpawn: (() => void) | undefined
    const { host: cortana } = host(tempRoot(), signer.key, {
      adapter: (commands) => {
        const inner = processes.factory(commands)
        return {
          ...inner,
          async spawn(spec) {
            if (holdSpawn) {
              holdSpawn = false
              await new Promise<void>((resolve) => {
                releaseSpawn = resolve
              })
            }
            return inner.spawn(spec)
          },
        }
      },
    })
    try {
      cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
      const activating = cortana.activate({ lanes: [LANE] })
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (releaseSpawn) break
        await Promise.resolve()
      }
      expect(releaseSpawn).toBeDefined()
      expect(cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })).toEqual({
        ok: false,
        code: 'update_in_progress',
      })
      const following =
        operation === 'activate' ? cortana.activate({ lanes: [LANE] }) : cortana[operation]()
      releaseSpawn!()
      expect((await activating).ok).toBe(true)
      expect((await following).ok).toBe(true)
      expect(processes.live.size).toBe(operation === 'activate' ? 1 : 0)
      expect(cortana.availability()).toBe(
        operation === 'uninstall'
          ? 'not_installed'
          : operation === 'deactivate'
            ? 'disabled'
            : 'active'
      )
      expect(processes.launched).toHaveLength(operation === 'activate' ? 2 : 1)
    } finally {
      releaseSpawn?.()
      await cortana.stop()
    }
  }
)
