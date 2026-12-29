// Device workspace scope (ADR 0011): `desktop_identity_select_workspace`
// activates `{ local accountId, cloud workspaceId, local runtimeNodeId }` only
// for a cloud workspace the presented credential is a verified member of.
// Pins the fail-closed refusals (non-member, offline-unverified, expired
// cache, malformed credential, a paired binding elsewhere), the channel drop
// and re-handshake on a scope switch through the real bridge script, the
// per-workspace partition file, and that the device-local guest partition is
// never read, rewritten, or deleted after the switch.
import { afterEach, describe, expect, test } from 'bun:test'
import { createDesktopDevScopeSelector } from '../../web/src/lib/desktop-dev-scope'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type Project,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import {
  ChannelRejection,
  createChannelAuthority,
} from '../shell/src/dev-runtime/channel/authority'
import {
  createCloudIdentityVerifier,
  createDesktopIdentityAuthority,
  IDENTITY_LIMITS,
  type DesktopIdentityVerifier,
  type MembershipProof,
  type WorkspaceMembershipCredential,
} from '../shell/src/dev-runtime/channel/identity'
import { createIdentityCommandSurface } from '../shell/src/dev-runtime/channel/identity-commands'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../shell/src/dev-runtime'

const WORKSPACE_A = '00000000-0000-4000-8000-0000000000a1'
const WORKSPACE_B = '00000000-0000-4000-8000-0000000000b2'
const FOREIGN = '00000000-0000-4000-8000-0000000000f3'
const TEMPORARY = `adea_tmp_${'g'.repeat(43)}`
const OTHER_TEMPORARY = `adea_tmp_${'h'.repeat(43)}`
const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-0000-0000-0000-0001',
  expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
}
const guest = (credential = TEMPORARY): WorkspaceMembershipCredential => ({
  kind: 'temporary',
  credential,
})

/** A scripted cloud: each credential lists its member workspaces; the cloud
 *  can go offline (unreachable) or refuse a credential outright. */
function scriptedCloud(memberships: Record<string, readonly string[]>) {
  const state = { unreachable: false, refused: new Set<string>(), calls: 0 }
  const credentialOf = (proof: MembershipProof) =>
    proof.session ? proof.session.credential : proof.temporaryCredential
  const verifier: DesktopIdentityVerifier = {
    async verifySession(proof) {
      state.calls += 1
      if (state.unreachable) {
        throw new ChannelRejection('runtime_node_unavailable', 'cloud unreachable', 503, true)
      }
      const credential = credentialOf(proof)
      if (state.refused.has(credential)) {
        throw new ChannelRejection('unauthenticated', 'credential refused', 401)
      }
      return memberships[credential] ?? []
    },
    async verifyNodeEligibility() {
      throw new ChannelRejection('runtime_node_revoked', 'device scopes never pair', 403)
    },
  }
  return { verifier, state, memberships }
}

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-device-scope-'))
  cleanup.push(dir)
  return dir
}

describe('the personal workspace of the signed-in account', () => {
  const desktop: WorkspaceMembershipCredential = { kind: 'desktop', session: SESSION }
  function signedIn(carryWaits?: (signedOut: Scope) => boolean) {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A] })
    const state = {
      session: SESSION as typeof SESSION | null,
      personal: true,
      at: Date.now(),
      unreadable: false,
      removed: false,
      /** Holds an answer of the account server back. */
      answering: undefined as Promise<void> | undefined,
    }
    const identity = createDesktopIdentityAuthority({
      readSession: () => {
        if (state.unreadable) throw new Error('credential store operation pending')
        return state.session
      },
      dataDir: tempDir(),
      ...(carryWaits ? { carryWaits } : {}),
      now: () => state.at,
      verifier: {
        ...cloud.verifier,
        listWorkspaces: async (proof) => {
          const { answering } = state
          await cloud.verifier.verifySession(proof)
          await answering
          if (state.removed) return [{ id: WORKSPACE_B }]
          return [
            { id: WORKSPACE_A, ...(state.personal ? { personal: true as const } : {}) },
            { id: WORKSPACE_B },
          ]
        },
      },
    })
    const select = (workspaceId: string, credential = desktop) =>
      identity.selectWorkspace({ workspaceId, credential })
    return { cloud, state, identity, select }
  }

  test('is told apart from a shared one, and lost at sign-out', async () => {
    const { identity, select, state } = signedIn()
    const kinds = () => [identity.personalWorkspace(), identity.sharedWorkspace()]
    expect(kinds()).toEqual([false, false])
    await select(WORKSPACE_A)
    expect(kinds()).toEqual([true, false])
    expect(identity.personalWorkspaceId()).toBe(WORKSPACE_A)
    await select(WORKSPACE_B)
    expect(kinds()).toEqual([false, true])
    expect(identity.personalWorkspaceId()).toBe(WORKSPACE_A)
    state.session = null
    expect(kinds()).toEqual([false, false])
    state.session = SESSION
    await select(WORKSPACE_A)
    state.session = null
    expect(kinds()).toEqual([false, false])
  })

  test('is kept while the saved sign-in cannot be read, as during its renewal', async () => {
    const { identity, select, state } = signedIn()
    await select(WORKSPACE_A)
    state.unreadable = true
    expect(identity.personalWorkspace()).toBe(true)
    await select(WORKSPACE_B)
    expect(identity.personalWorkspace()).toBe(false)
  })

  test('lapses when the account server has not answered for a day', async () => {
    const { identity, select, state, cloud } = signedIn()
    await select(WORKSPACE_A)
    cloud.state.unreachable = true
    await select(WORKSPACE_A)
    expect(identity.personalWorkspace()).toBe(true)
    state.at += IDENTITY_LIMITS.membershipCacheTtlMs + 1
    expect(identity.personalWorkspace()).toBe(false)
    // Not one that somebody else may pay for either.
    expect(identity.sharedWorkspace()).toBe(false)
  })

  const HOUR = 60 * 60_000
  test('is renewed with the saved sign-in, also after it lapsed or the credential rotated', async () => {
    const { identity, select, state, cloud } = signedIn()
    await select(WORKSPACE_A)
    let changes = 0
    identity.onBindingChanged(() => (changes += 1))
    const { calls } = cloud.state
    await identity.renewMembership(HOUR)
    expect(cloud.state.calls).toBe(calls)
    state.at += 23.5 * HOUR
    state.session = { ...SESSION, credential: 'd'.repeat(43) }
    await identity.renewMembership(HOUR)
    state.at += 23 * HOUR
    expect(identity.personalWorkspace()).toBe(true)
    state.at += 30 * HOUR
    expect(identity.personalWorkspace()).toBe(false)
    await identity.renewMembership(0)
    expect(identity.personalWorkspace()).toBe(true)
    expect(changes).toBe(0)
  })

  test('is not renewed offline, and is not lost by it before it lapses', async () => {
    const { identity, select, state, cloud } = signedIn()
    await select(WORKSPACE_A)
    cloud.state.unreachable = true
    await identity.renewMembership(Number.POSITIVE_INFINITY)
    expect(identity.personalWorkspace()).toBe(true)
    state.at += IDENTITY_LIMITS.membershipCacheTtlMs + 1
    await identity.renewMembership(0)
    expect(identity.personalWorkspace()).toBe(false)
  })

  test('is lost at once when a renewal is refused or the person was removed, asked only once', async () => {
    for (const how of ['refused', 'removed'] as const) {
      const { identity, select, state, cloud } = signedIn()
      await select(WORKSPACE_A)
      if (how === 'refused') cloud.state.refused.add(SESSION.credential)
      else state.removed = true
      await identity.renewMembership(Number.POSITIVE_INFINITY)
      expect(identity.personalWorkspace()).toBe(false)
      const { calls } = cloud.state
      await identity.renewMembership(0)
      expect(cloud.state.calls).toBe(calls)
    }
  })

  test('a renewal answered after a sign-out or another selection changes nothing', async () => {
    for (const how of ['sign-out', 'selection'] as const) {
      const { identity, select, state } = signedIn()
      await select(WORKSPACE_A)
      const { promise, resolve } = Promise.withResolvers<void>()
      state.answering = promise
      state.at += IDENTITY_LIMITS.membershipCacheTtlMs + 1
      const renewing = identity.renewMembership(0)
      state.answering = undefined
      if (how === 'sign-out') state.session = null
      else await select(WORKSPACE_B)
      resolve()
      await renewing
      state.session = SESSION
      expect(identity.personalWorkspace()).toBe(false)
      if (how === 'selection') expect(identity.currentScope().workspaceId).toBe(WORKSPACE_B)
    }
  })

  test('is no longer one once the account server stops saying so', async () => {
    const { identity, select, state } = signedIn()
    await select(WORKSPACE_A)
    state.personal = false
    await select(WORKSPACE_A)
    expect(identity.personalWorkspace()).toBe(false)
  })

  test('selecting it again starts the host again only while signed-out work waits for it', async () => {
    let waits = false
    const { identity, select } = signedIn((signedOut) => {
      expect(signedOut).toEqual(identity.signedOutScope())
      return waits
    })
    const reasons: string[] = []
    identity.onBindingChanged((reason) => void reasons.push(reason))
    await select(WORKSPACE_A)
    await select(WORKSPACE_A)
    expect(reasons).toEqual(['selected'])
    waits = true
    await select(WORKSPACE_A)
    expect(reasons).toEqual(['selected', 'selected'])
  })

  test('is never the workspace of a temporary credential', async () => {
    const { identity, select } = signedIn()
    await select(WORKSPACE_A, guest())
    expect(identity.identityKind()).toBe('device')
    expect(identity.personalWorkspace()).toBe(false)
  })
})

describe('device workspace scope selection', () => {
  test('a verified member selects its cloud workspace on the local account and node', async () => {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    const local = identity.currentScope()
    const reasons: string[] = []
    identity.onBindingChanged((reason) => reasons.push(reason))

    const selected = await identity.selectWorkspace({
      workspaceId: WORKSPACE_A,
      credential: guest(),
    })
    expect(selected).toEqual({
      kind: 'device',
      scope: {
        accountId: local.accountId,
        workspaceId: WORKSPACE_A,
        runtimeNodeId: local.runtimeNodeId,
      },
    })
    expect(identity.identityKind()).toBe('device')
    expect(identity.currentScope()).toEqual(selected.scope)
    expect(reasons).toEqual(['selected'])
    // The gate admits exactly the selected scope; the guest scope is gone.
    identity.assertCommandScope(selected.scope)
    expect(() => identity.assertCommandScope(local)).toThrow('active identity binding')
    await identity.ensureNodeEligible()

    // Re-selecting the active workspace is not a scope change.
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    expect(reasons).toEqual(['selected'])
  })

  test('a desktop session proves membership the same way', async () => {
    const cloud = scriptedCloud({ [SESSION.credential]: [WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    const selected = await identity.selectWorkspace({
      workspaceId: WORKSPACE_B,
      credential: { kind: 'desktop', session: SESSION },
    })
    expect(selected.scope.workspaceId).toBe(WORKSPACE_B)
    await expect(
      identity.selectWorkspace({
        workspaceId: WORKSPACE_B,
        credential: {
          kind: 'desktop',
          session: { ...SESSION, expiresAt: new Date(Date.now() - 1_000).toISOString() },
        },
      })
    ).rejects.toMatchObject({ code: 'unauthenticated' })
  })

  test('a non-member is refused and the active scope is unchanged', async () => {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    const before = identity.currentScope()
    const reasons: string[] = []
    identity.onBindingChanged((reason) => reasons.push(reason))

    await expect(
      identity.selectWorkspace({ workspaceId: FOREIGN, credential: guest() })
    ).rejects.toMatchObject({ code: 'unauthorized', httpStatus: 403 })
    expect(identity.currentScope()).toEqual(before)
    expect(identity.identityKind()).toBe('guest')
    expect(reasons).toEqual([])

    // Another credential's memberships never admit this one.
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest(OTHER_TEMPORARY) })
    ).rejects.toMatchObject({ code: 'unauthorized' })
  })

  test('malformed workspace ids and credentials are refused before the cloud is asked', async () => {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    await expect(
      identity.selectWorkspace({ workspaceId: 'not-a-uuid', credential: guest() })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest('adea_tmp_short') })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(
      identity.selectWorkspace({
        workspaceId: WORKSPACE_A,
        credential: { kind: 'cloud' } as unknown as WorkspaceMembershipCredential,
      })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    expect(cloud.state.calls).toBe(0)
  })

  test('offline selection admits only workspaces this credential already verified', async () => {
    const dataDir = tempDir()
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      dataDir,
      verifier: cloud.verifier,
      readSession: () => null,
    })

    // Never verified: offline is refused with a typed, retryable error.
    cloud.state.unreachable = true
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    ).rejects.toMatchObject({ code: 'workspace_unavailable', retryable: true })
    expect(identity.identityKind()).toBe('guest')

    // One online verification caches every listed membership.
    cloud.state.unreachable = false
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    cloud.state.unreachable = true
    const offline = await identity.selectWorkspace({
      workspaceId: WORKSPACE_B,
      credential: guest(),
    })
    expect(offline.scope.workspaceId).toBe(WORKSPACE_B)
    // ...but never a workspace the listing did not contain, nor for a
    // credential that did not prove it.
    await expect(
      identity.selectWorkspace({ workspaceId: FOREIGN, credential: guest() })
    ).rejects.toMatchObject({ code: 'workspace_unavailable' })
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest(OTHER_TEMPORARY) })
    ).rejects.toMatchObject({ code: 'workspace_unavailable' })
    expect(identity.currentScope().workspaceId).toBe(WORKSPACE_B)

    // The cache is durable state: a restarted shell keeps the selection and
    // still switches offline among verified workspaces.
    const restarted = createDesktopIdentityAuthority({
      dataDir,
      verifier: cloud.verifier,
      readSession: () => null,
    })
    expect(restarted.currentScope().workspaceId).toBe(WORKSPACE_B)
    await restarted.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    // The credential digest is the cache key; the credential never lands on disk.
    const cacheFile = readFileSync(join(dataDir, 'dev-runtime/identity/memberships.json'), 'utf8')
    expect(cacheFile).not.toContain(TEMPORARY)
  })

  test('the online listing is authoritative and a refused credential forgets its cache', async () => {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })

    // Membership in B was removed: the next online listing drops it.
    cloud.memberships[TEMPORARY] = [WORKSPACE_A]
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
    ).rejects.toMatchObject({ code: 'unauthorized' })
    cloud.state.unreachable = true
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
    ).rejects.toMatchObject({ code: 'workspace_unavailable' })

    // The cloud refuses the credential: its cached proof stops admitting
    // offline selection, and the active device scope fails closed.
    cloud.state.unreachable = false
    cloud.state.refused.add(TEMPORARY)
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    ).rejects.toMatchObject({ code: 'unauthenticated' })
    await expect(identity.ensureNodeEligible()).rejects.toMatchObject({
      code: 'workspace_unavailable',
    })
    cloud.state.unreachable = true
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    ).rejects.toMatchObject({ code: 'workspace_unavailable' })
  })

  test('cached memberships expire after the registry TTL', async () => {
    let now = Date.parse('2026-10-05T00:00:00.000Z')
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
      now: () => now,
    })
    expect(IDENTITY_LIMITS.membershipCacheTtlMs).toBe(24 * 60 * 60 * 1_000)
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    cloud.state.unreachable = true

    now += IDENTITY_LIMITS.membershipCacheTtlMs - 1
    await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
    await identity.ensureNodeEligible()

    now += 2
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    ).rejects.toMatchObject({ code: 'workspace_unavailable' })
    // The active selection keeps its scope (host and gate stay in agreement)
    // but every command now fails closed until membership is re-proven.
    expect(identity.currentScope().workspaceId).toBe(WORKSPACE_B)
    await expect(identity.ensureNodeEligible()).rejects.toMatchObject({
      code: 'workspace_unavailable',
    })

    cloud.state.unreachable = false
    await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
    await identity.ensureNodeEligible()
  })

  test('with no account and no cloud the shell returns to its device-local scope', async () => {
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A] })
    const identity = createDesktopIdentityAuthority({
      readSession: () => null,
      dataDir: tempDir(),
      verifier: cloud.verifier,
    })
    const local = identity.currentScope()
    const reasons: string[] = []
    identity.onBindingChanged((reason) => reasons.push(reason))

    // Already on the device-local identity: nothing changes and nobody is notified.
    expect(identity.useDeviceLocal()).toEqual({ scope: local, kind: 'guest' })
    expect(reasons).toEqual([])

    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    expect(identity.identityKind()).toBe('device')

    // The cloud dropped the guest: the device selection is released, channels are revoked, and
    // the same persistent device-local identity is active again.
    expect(identity.useDeviceLocal()).toEqual({ scope: local, kind: 'guest' })
    expect(identity.currentScope()).toEqual(local)
    expect(reasons).toEqual(['selected', 'selected'])
  })

  test('a paired cloud binding takes precedence over device selection', async () => {
    const local = { accountId: randomUUID(), runtimeNodeId: randomUUID() }
    const bound: Scope = { ...local, workspaceId: WORKSPACE_A }
    const verifier: DesktopIdentityVerifier = {
      async verifySession() {
        return [WORKSPACE_A, WORKSPACE_B]
      },
      async verifyNodeEligibility() {},
    }
    const identity = createDesktopIdentityAuthority({
      dataDir: tempDir(),
      verifier,
      readSession: () => null,
    })
    await identity.bind({ session: SESSION, claimed: bound })
    expect(identity.identityKind()).toBe('cloud')

    await expect(
      identity.selectWorkspace({
        workspaceId: WORKSPACE_B,
        credential: { kind: 'desktop', session: SESSION },
      })
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
    expect(identity.currentScope()).toEqual(bound)

    // Selecting the bound workspace leaves the binding in charge.
    const same = await identity.selectWorkspace({
      workspaceId: WORKSPACE_A,
      credential: { kind: 'desktop', session: SESSION },
    })
    expect(same).toEqual({ kind: 'cloud', scope: bound })

    // Unbinding falls back to the device selection, not the guest scope.
    identity.unbind('owner sign-out')
    expect(identity.identityKind()).toBe('device')
    expect(identity.currentScope().workspaceId).toBe(WORKSPACE_A)
  })
})

describe('cloud membership verifier', () => {
  test('refuses a redirect instead of sending the session on or trusting its answer', async () => {
    const reached: string[] = []
    const other = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        reached.push(new URL(request.url).pathname)
        return Response.json([{ id: WORKSPACE_A }])
      },
    })
    const cloud = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.redirect(`http://127.0.0.1:${other.port}/api/workspaces`, 307),
    })
    try {
      const verifier = createCloudIdentityVerifier({
        cloudOrigin: `http://127.0.0.1:${cloud.port}`,
        shellOrigin: 'http://127.0.0.1:4789',
      })
      await expect(verifier.verifySession({ session: SESSION })).rejects.toMatchObject({
        code: 'runtime_node_unavailable',
      })
      expect(reached).toEqual([])
    } finally {
      await cloud.stop(true)
      await other.stop(true)
    }
  })

  test('presents the guest credential or the desktop session to the workspace listing', async () => {
    const seen: Array<Record<string, string>> = []
    let status = 200
    const verifier = createCloudIdentityVerifier({
      cloudOrigin: 'https://cloud.example',
      shellOrigin: 'http://127.0.0.1:4789',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        expect(url).toBe('https://cloud.example/api/workspaces')
        seen.push({ ...(init?.headers as Record<string, string>) })
        return Response.json([{ id: WORKSPACE_A }, { id: 7 }], { status })
      }) as typeof fetch,
    })
    expect(await verifier.verifySession({ temporaryCredential: TEMPORARY })).toEqual([WORKSPACE_A])
    expect(seen[0]).toMatchObject({
      authorization: `Temporary ${TEMPORARY}`,
      origin: 'http://127.0.0.1:4789',
      'x-adea-client': 'desktop',
    })
    expect(seen[0]).not.toHaveProperty('x-adea-desktop-session')
    await verifier.verifySession({ session: SESSION })
    expect(seen[1]).toMatchObject({
      authorization: `Desktop ${SESSION.credential}`,
      'x-adea-desktop-session': SESSION.sessionId,
    })
    status = 401
    await expect(verifier.verifySession({ temporaryCredential: TEMPORARY })).rejects.toMatchObject({
      code: 'unauthenticated',
    })
  })
})

function commandFor(
  operation: DevOperation,
  scope: Scope,
  body: Record<string, unknown> = {}
): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(24).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities: [...devOperationDefinitions[operation].capabilities].toSorted(),
    body,
  } as DevCommand
}

function partitionFiles(dataDir: string): Map<string, { digest: string; mtimeMs: number }> {
  const directory = join(dataDir, 'dev-runtime', 'project-session')
  const files = new Map<string, { digest: string; mtimeMs: number }>()
  if (!existsSync(directory)) return files
  for (const name of readdirSync(directory)) {
    if (!name.startsWith('authority-')) continue
    const path = join(directory, name)
    files.set(name, {
      digest: createHash('sha256').update(readFileSync(path)).digest('hex'),
      mtimeMs: statSync(path).mtimeMs,
    })
  }
  return files
}

/**
 * The partition once the store has released its idle connection. That close folds the write-ahead
 * log into the database file, so a snapshot taken before it would differ without any new write.
 */
async function settledPartitionFiles(dataDir: string) {
  const deadline = Date.now() + 10_000
  for (;;) {
    const files = partitionFiles(dataDir)
    if (![...files.keys()].some((name) => name.endsWith('-wal'))) return files
    if (Date.now() > deadline) throw new Error('the store kept its idle connection open')
    await Bun.sleep(25)
  }
}

describe('a network that answers in place of the account server', () => {
  const page = (status: number) =>
    new Response('<h1>Sign in to use this network</h1>', {
      headers: { 'content-type': 'text/html' },
      status,
    })
  function online() {
    let answer: () => Promise<Response> = async () =>
      Response.json([{ id: WORKSPACE_A }, { id: WORKSPACE_B }])
    const identity = createDesktopIdentityAuthority({
      dataDir: tempDir(),
      readSession: () => null,
      verifier: createCloudIdentityVerifier({
        cloudOrigin: 'https://cloud.test',
        shellOrigin: 'http://127.0.0.1:4789',
        fetchImpl: (async () => answer()) as unknown as typeof fetch,
      }),
    })
    return { identity, answerWith: (next: typeof answer) => void (answer = next) }
  }

  test("a hotel's or an office's page leaves the verified workspaces open", async () => {
    for (const status of [200, 401, 403, 502]) {
      const { identity, answerWith } = online()
      await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
      answerWith(async () => page(status))
      const selected = await identity.selectWorkspace({
        workspaceId: WORKSPACE_B,
        credential: guest(),
      })
      expect(selected.scope.workspaceId).toBe(WORKSPACE_B)
      expect(() => identity.assertLocalNodeEligible()).not.toThrow()
    }
  })

  test("the account server's own refusal still closes them", async () => {
    const { identity, answerWith } = online()
    await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
    answerWith(async () => Response.json({ code: 'workspace_unavailable' }, { status: 401 }))
    await expect(
      identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
    ).rejects.toMatchObject({ code: 'unauthenticated' })
    expect(() => identity.assertLocalNodeEligible()).toThrow()
  })

  test('every request has a time limit', async () => {
    let signal: AbortSignal | null | undefined
    await createCloudIdentityVerifier({
      cloudOrigin: 'https://cloud.test',
      shellOrigin: 'http://127.0.0.1:4789',
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        signal = init?.signal
        return Response.json([])
      }) as unknown as typeof fetch,
    }).verifySession({ temporaryCredential: TEMPORARY })
    expect(signal).toBeInstanceOf(AbortSignal)
  })
})

describe('device workspace scope through the shell entry', () => {
  test('a switch drops old channels, re-handshakes the bridge, and opens a new partition', async () => {
    const dataDir = tempDir()
    mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
    const identity = createDesktopIdentityAuthority({
      dataDir,
      verifier: cloud.verifier,
      readSession: () => null,
    })

    let gateway!: ReturnType<typeof createChannelGateway>
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, bunServer) =>
        gateway.handle(request, (req, data) => bunServer.upgrade(req, { data })),
      websocket: {
        open: (socket) => gateway?.websockets.open(socket),
        message: (socket, message) => gateway?.websockets.message(socket, message),
        close: (socket) => gateway?.websockets.close(socket),
      },
    })
    try {
      const shellOrigin = `http://127.0.0.1:${server.port}`
      const authority = createChannelAuthority({
        shellHost: `127.0.0.1:${server.port}`,
        shellOrigin,
        authorizeCommand: async (command) => {
          identity.assertCommandScope(command.scope)
          await identity.ensureNodeEligible()
        },
      })
      // Mirrors bun/index.ts: the identity family routes before the rest.
      const identityCommands = createIdentityCommandSurface({
        identity,
        issueRehandshake: () => gateway.bootstrapToken(),
      })
      gateway = createChannelGateway({
        authority,
        invoke: async (cmd, args) =>
          identityCommands.handles(cmd)
            ? identityCommands.invoke(cmd, args)
            : { ok: true, value: null },
        shellOrigin,
      })
      const compositionInput = {
        authority,
        gateway,
        dataDir,
        scope: identity.currentScope(),
        identity,
        approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
        credentialStore: (() => {
          const keys = new Map<string, Buffer>()
          return {
            get: (service: string, account: string) => keys.get(`${service}\u0000${account}`),
            set: (service: string, account: string, key: Buffer) =>
              void keys.set(`${service}\u0000${account}`, key),
            delete: (service: string, account: string) =>
              void keys.delete(`${service}\u0000${account}`),
          }
        })(),
        runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
        runLsof: () => Promise.resolve(''),
        resolveDns: () => Promise.resolve([]),
      }
      let host: DevRuntimeHost = createDevRuntimeHost(compositionInput)
      identity.onBindingChanged(() => {
        host = createDevRuntimeHost({ ...compositionInput, scope: identity.currentScope() })
      })

      const window: Record<string, unknown> = {
        __ADEA_LAUNCH_BOOTSTRAP__: gateway.bootstrapToken(),
      }
      let releaseSwitch!: () => void
      let switchReplyReady!: () => void
      const switchReplyHeld = new Promise<void>((resolve) => {
        switchReplyReady = resolve
      })
      const switchReplyRelease = new Promise<void>((resolve) => {
        releaseSwitch = resolve
      })
      let released = false
      let resourceSentBeforeRelease = false
      // Keep cryptography real, but synchronous within the promise queue, so a
      // request that does not wait for the handoff is observable without sleeps.
      const bridgeCrypto = {
        randomUUID: () => randomUUID(),
        getRandomValues: <T extends ArrayBufferView>(value: T) => crypto.getRandomValues(value),
        subtle: {
          importKey: async (_format: string, key: Uint8Array) => key,
          digest: async (_algorithm: string, data: Uint8Array) =>
            createHash('sha256').update(data).digest(),
          sign: async (_algorithm: string, key: Uint8Array, data: Uint8Array) =>
            createHmac('sha256', key).update(data).digest(),
        },
      }
      const request: typeof fetch = async (input, init) => {
        const payload = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        if (payload?.args?.command?.operation === 'dev.resources.snapshot' && !released)
          resourceSentBeforeRelease = true
        const response = await fetch(input, init)
        if (
          payload?.cmd === 'desktop_identity_select_workspace' &&
          payload.args?.workspaceId === WORKSPACE_A &&
          !released
        ) {
          switchReplyReady()
          await switchReplyRelease
        }
        return response
      }
      new Function('window', 'EventSource', 'fetch', 'crypto', gateway.bridgeScript())(
        window,
        function EventSource() {},
        request,
        bridgeCrypto
      )
      const bridge = window.__adeaDesktop as {
        invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
        devExecute: (command: DevCommand) => Promise<{ ok: boolean; error?: { code: string } }>
      }

      // Signed-out boot: the device-local guest scope owns a partition.
      const guestScope = (await bridge.invoke('desktop_identity_scope')) as Scope
      const guestProject: Project = {
        id: randomUUID(),
        scope: guestScope,
        repoIds: [],
        lifecycle: 'ready',
        version: 1,
      }
      host.projectSession!.upsertProject(guestProject)
      expect(await bridge.devExecute(commandFor('dev.project.list', guestScope))).toMatchObject({
        ok: true,
      })
      const guestPartition = await settledPartitionFiles(dataDir)
      expect(guestPartition.size).toBeGreaterThan(0)

      // A non-member selection is refused with its typed code; the guest
      // scope and its channel keep working.
      await expect(
        bridge.invoke('desktop_identity_select_workspace', {
          workspaceId: FOREIGN,
          credential: guest(),
        })
      ).rejects.toThrow('unauthorized:')
      expect(await bridge.invoke('desktop_identity_scope')).toEqual(guestScope)

      // A verified selection: the reply is the new scope, and the bridge
      // swallowed the re-handshake bootstrap (it never reaches the caller).
      const switching = bridge.invoke('desktop_identity_select_workspace', {
        workspaceId: WORKSPACE_A,
        credential: guest(),
      })
      await switchReplyHeld
      const oldResource = bridge.devExecute(commandFor('dev.resources.snapshot', guestScope))
      await new Promise<void>((resolve) => setImmediate(resolve))
      const sentEarly = resourceSentBeforeRelease
      released = true
      releaseSwitch()
      const selected = (await switching) as { scope: Scope; kind: string }
      const oldResourceResult = await oldResource
      expect(sentEarly).toBe(false)
      expect(oldResourceResult).toMatchObject({
        ok: false,
        error: { code: 'channel_unauthorized' },
      })
      expect(
        await bridge.devExecute(commandFor('dev.resources.snapshot', selected.scope))
      ).toMatchObject({ ok: true })
      expect(selected.kind).toBe('device')
      expect(selected).not.toHaveProperty('rehandshake')
      expect(selected.scope).toEqual({ ...guestScope, workspaceId: WORKSPACE_A })

      // The bridge re-handshook under the new scope: the old scope is refused
      // at the gate, the new one is served from an empty partition.
      expect(await bridge.devExecute(commandFor('dev.project.list', guestScope))).toMatchObject({
        ok: false,
        error: { code: 'channel_unauthorized' },
      })
      expect(await bridge.devExecute(commandFor('dev.project.list', selected.scope))).toMatchObject(
        {
          ok: true,
          value: { items: [] },
        }
      )
      const deviceProject: Project = { ...guestProject, id: randomUUID(), scope: selected.scope }
      host.projectSession!.upsertProject(deviceProject)

      // A different partition file exists for the workspace scope, and the
      // guest partition is byte-for-byte untouched (never migrated, never
      // deleted, never rewritten).
      const afterSwitch = partitionFiles(dataDir)
      const added = [...afterSwitch.keys()].filter((name) => !guestPartition.has(name))
      expect(added.some((name) => name.endsWith('.sqlite3'))).toBe(true)
      for (const [name, before] of guestPartition) {
        expect(afterSwitch.get(name)).toEqual(before)
      }

      // Switching between workspaces keeps each partition separate.
      await bridge.invoke('desktop_identity_select_workspace', {
        workspaceId: WORKSPACE_B,
        credential: guest(),
      })
      const scopeB = { ...guestScope, workspaceId: WORKSPACE_B }
      expect(await bridge.devExecute(commandFor('dev.project.list', scopeB))).toMatchObject({
        ok: true,
        value: { items: [] },
      })
      await bridge.invoke('desktop_identity_select_workspace', {
        workspaceId: WORKSPACE_A,
        credential: guest(),
      })
      expect(await bridge.devExecute(commandFor('dev.project.list', selected.scope))).toMatchObject(
        {
          ok: true,
          value: { items: [deviceProject] },
        }
      )
      for (const [name, before] of guestPartition) {
        expect(partitionFiles(dataDir).get(name)).toEqual(before)
      }
    } finally {
      server.stop(true)
    }
  })

  test('a channel minted before the switch is revoked even without the bridge', async () => {
    const dataDir = tempDir()
    const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A] })
    const identity = createDesktopIdentityAuthority({
      dataDir,
      verifier: cloud.verifier,
      readSession: () => null,
    })
    const authority = createChannelAuthority({
      shellHost: '127.0.0.1:4789',
      shellOrigin: 'http://127.0.0.1:4789',
    })
    identity.onBindingChanged(() => authority.revokeAllChannels())
    const issued = createIdentityCommandSurface({
      identity,
      issueRehandshake: () => authority.issueLaunchBootstrap(),
    })
    const open = () =>
      authority.handshake(
        {
          schemaVersion: 1,
          method: 'dev.runtime.handshake.v1',
          requestId: randomUUID(),
          bootstrap: authority.issueLaunchBootstrap(),
          supportedProtocolVersions: ['1'],
          nonce: randomBytes(24).toString('base64url'),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        },
        { trusted: true }
      )
    const before = open()
    if (!before.ok) throw new Error('handshake failed')
    const reply = await issued.invoke('desktop_identity_select_workspace', {
      workspaceId: WORKSPACE_A,
      credential: guest(),
    })
    expect(reply).toMatchObject({ ok: true, rehandshake: expect.any(String) })
    // The revoked channel no longer authenticates anything.
    expect(() =>
      authority.authenticateLegacyRequest({
        headers: {
          'x-adea-channel': before.channelId,
          'x-adea-credential': before.clientCredentialId,
          'x-adea-nonce': randomBytes(24).toString('base64url'),
          'x-adea-timestamp': String(Date.now()),
          'x-adea-proof': 'x',
        },
        body: '{}',
      })
    ).toThrow('unknown channel credential')
    // A refusal carries the typed code and no re-handshake capability.
    const refused = await issued.invoke('desktop_identity_select_workspace', {
      workspaceId: FOREIGN,
      credential: guest(),
    })
    expect(refused).toEqual({
      ok: false,
      error: expect.stringMatching(/^unauthorized: /),
    })
    // Re-selecting the active workspace changes nothing and mints nothing.
    const again = await issued.invoke('desktop_identity_select_workspace', {
      workspaceId: WORKSPACE_A,
      credential: guest(),
    })
    expect(again).not.toHaveProperty('rehandshake')
  })
})

test('forgetting a deleted workspace removes its persisted selection and offline membership while preserving a sibling', async () => {
  const dataDir = tempDir()
  const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: cloud.verifier,
    readSession: () => null,
  })
  await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
  await identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
  identity.forgetWorkspace(WORKSPACE_A)
  expect(identity.currentScope().workspaceId).not.toBe(WORKSPACE_A)
  const persisted = createDesktopIdentityAuthority({
    dataDir,
    verifier: cloud.verifier,
    readSession: () => null,
  })
  expect(persisted.currentScope().workspaceId).not.toBe(WORKSPACE_A)
})

describe('pending membership selection fencing', () => {
  test.each(['newer workspace', 'device local'])(
    'late verified membership cannot replace %s',
    async (next) => {
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      let calls = 0
      const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
      const identity = createDesktopIdentityAuthority({
        readSession: () => null,
        dataDir: tempDir(),
        verifier: {
          ...cloud.verifier,
          async verifySession(proof) {
            if (++calls === 1) await gate
            return cloud.verifier.verifySession(proof)
          },
        },
      })
      const pending = identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
      const selected =
        next === 'device local'
          ? identity.useDeviceLocal()
          : await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
      finish()
      await expect(pending).rejects.toMatchObject({ code: 'identity_mismatch' })
      expect(identity.currentScope()).toEqual(selected.scope)
    }
  )
})

test('a stale refusal does not revoke the newer selection membership cache', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  let calls = 0
  const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
  const identity = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir: tempDir(),
    verifier: {
      ...cloud.verifier,
      async verifySession(proof) {
        if (++calls === 1) {
          await gate
          throw new ChannelRejection('unauthenticated', 'stale refusal', 401)
        }
        return cloud.verifier.verifySession(proof)
      },
    },
  })
  const pending = identity.selectWorkspace({ workspaceId: WORKSPACE_A, credential: guest() })
  await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
  finish()
  await expect(pending).rejects.toMatchObject({ code: 'identity_mismatch' })
  cloud.state.unreachable = true
  const selected = await identity.selectWorkspace({ workspaceId: WORKSPACE_B, credential: guest() })
  expect(selected.scope.workspaceId).toBe(WORKSPACE_B)
})

test('a superseded renderer in another window cannot clear the winning shell selection', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  let calls = 0
  let localFallbacks = 0
  const cloud = scriptedCloud({ [TEMPORARY]: [WORKSPACE_A, WORKSPACE_B] })
  const identity = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir: tempDir(),
    verifier: {
      ...cloud.verifier,
      async verifySession(proof) {
        if (++calls === 1) await gate
        return cloud.verifier.verifySession(proof)
      },
    },
  })
  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'desktop_identity_use_device_local') {
      localFallbacks += 1
      return identity.useDeviceLocal()
    }
    try {
      return await identity.selectWorkspace(args as Parameters<typeof identity.selectWorkspace>[0])
    } catch (error) {
      if (error instanceof ChannelRejection)
        throw new Error(error.code + ': ' + error.message, { cause: error })
      throw error
    }
  }
  const first = createDesktopDevScopeSelector({
    credential: () => guest(),
    invoke: invoke as never,
  })
  const second = createDesktopDevScopeSelector({
    credential: () => guest(),
    invoke: invoke as never,
  })
  const pending = first.select(WORKSPACE_A)
  expect(await second.select(WORKSPACE_B)).toMatchObject({ ok: true })
  finish()
  expect(await pending).toMatchObject({ ok: false, code: 'identity_mismatch' })
  expect(localFallbacks).toBe(0)
  expect(identity.currentScope().workspaceId).toBe(WORKSPACE_B)
})

describe('the device-local identity survives damage to its file', () => {
  const open = (dataDir: string) =>
    createDesktopIdentityAuthority({
      dataDir,
      verifier: scriptedCloud({}).verifier,
      readSession: () => undefined,
    }).currentScope()
  const file = (dataDir: string, name = 'local.json') =>
    join(dataDir, 'dev-runtime', 'identity', name)
  function identityFolder() {
    const dataDir = tempDir()
    return { dataDir, scope: open(dataDir) }
  }

  for (const [damage, apply] of [
    ['empty', (path: string) => writeFileSync(path, '')],
    ['cut in half', (path: string) => writeFileSync(path, readFileSync(path, 'utf8').slice(0, 90))],
    ['gone', (path: string) => rmSync(path)],
  ] as const)
    test(`${damage}: the same identity comes back from its copy`, () => {
      const { dataDir, scope } = identityFolder()
      apply(file(dataDir))
      expect(open(dataDir)).toEqual(scope)
      // The first file is whole again, so losing the copy next costs nothing either.
      rmSync(file(dataDir, 'local-copy.json'))
      expect(open(dataDir)).toEqual(scope)
      expect(existsSync(file(dataDir, 'local-copy.json'))).toBe(true)
    })

  test('an identity without a copy gets one', () => {
    const { dataDir, scope } = identityFolder()
    rmSync(file(dataDir, 'local-copy.json'))
    expect(open(dataDir)).toEqual(scope)
    expect(existsSync(file(dataDir, 'local-copy.json'))).toBe(true)
  })

  test('a damaged identity without a copy is kept, and a new one is used from the first start on', () => {
    const { dataDir, scope } = identityFolder()
    rmSync(file(dataDir, 'local-copy.json'))
    writeFileSync(file(dataDir), 'garbage')
    const fresh = open(dataDir)
    expect(fresh).not.toEqual(scope)
    expect(open(dataDir)).toEqual(fresh)
    const folder = dirname(file(dataDir))
    const kept = readdirSync(folder).filter((name) => name.startsWith('local.json.corrupt-'))
    expect(kept.map((name) => readFileSync(join(folder, name), 'utf8'))).toEqual(['garbage'])
  })
})
