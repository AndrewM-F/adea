// The Cortana App Library add-on, desktop host side (ADR 0019, cortana#2336): a fake signed
// release under a test key verifies, installs under addons/cortana, provisions the loopback lane,
// runs `cortana serve --addon-root` under the M10 supervision engine, answers Agent HQ's proposal
// calls as the approver, and uninstalls with an offered memory export and no residue.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  cortanaManifestDigest,
  verifyCortanaArtifact,
  type CortanaAddOnManifest,
  type CortanaReleaseKey,
  CORTANA_RELEASE_KEYS,
} from '../shell/src/cortana-add-on/artifact'
import { createCortanaAddOnHost, type CortanaWorkspaceLane } from '../shell/src/cortana-add-on/host'
import type { ComponentCommand } from '../shell/src/supervision/process-adapter'
import { createCommandSurface } from '../shell/src/commands'
import { piHostEnvironment, piHostSecrets, startPiHost } from '../shell/src/pi-device/host'

const ALL_PERMISSIONS = [
  'context-read',
  'memory-propose',
  'memory-write-approved',
  'loopback-service',
  'supervised-process',
  'connector-egress',
]

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cortana-add-on-'))
  roots.push(root)
  return root
}

/** A fake Cortana release signed with a test key; the real key belongs to the release lane. */
function fakeRelease(overrides: Partial<CortanaAddOnManifest> = {}) {
  const root = tempRoot()
  const artifactPath = join(root, 'cortana-release')
  writeFileSync(artifactPath, '#!/bin/sh\necho fake cortana\n')
  const artifactDigest = createHash('sha256').update(readFileSync(artifactPath)).digest('hex')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  const key: CortanaReleaseKey = {
    keyId: 'cortana-release-test',
    publicKey: raw.toString('base64'),
  }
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

describe('verifying a signed Cortana release', () => {
  test('a release under a trusted key whose artifact matches verifies', () => {
    const release = fakeRelease()
    const result = verifyCortanaArtifact({ ...release, trustedKeys: [release.key] })
    expect(result.ok).toBe(true)
  })

  test('the digest is Cortana’s: compact JSON in manifest field order', () => {
    // Cortana's addon.rs pins this vector: `AddonManifest::current("1.2.3", "a" * 64).digest()`.
    const manifest: CortanaAddOnManifest = {
      contract_version: 'cortana.addon.v1',
      entry_id: 'adea.addon.cortana',
      product: 'Cortana',
      version: '1.2.3',
      artifact_digest: 'a'.repeat(64),
      provider_contract_version: 'cortana.provider.v1',
      context_contract_version: 'cortana.context.v1',
      memory_proposal_contract_version: 'cortana.memory-proposal.v1',
      requested_permissions: ALL_PERMISSIONS as CortanaAddOnManifest['requested_permissions'],
      transports: ['direct_local'],
      install_kind: 'managed-data-dir',
      data_location: 'addons/cortana',
      required: false,
    }
    expect(cortanaManifestDigest(manifest)).toBe(CORTANA_MANIFEST_PARITY_DIGEST)
  })

  test('the app trusts no release key until the release lane adds the production one', () => {
    const release = fakeRelease()
    expect(CORTANA_RELEASE_KEYS).toEqual([])
    expect(verifyCortanaArtifact(release)).toEqual({ ok: false, code: 'untrusted_key' })
  })

  test('each failed step is refused by name', () => {
    const release = fakeRelease()
    const other = fakeRelease()
    expect(
      verifyCortanaArtifact({ ...release, trustedKeys: [{ ...other.key, keyId: 'other' }] })
    ).toEqual({
      ok: false,
      code: 'untrusted_key',
    })
    expect(
      verifyCortanaArtifact({
        ...release,
        trustedKeys: [{ ...other.key, keyId: release.key.keyId }],
      })
    ).toEqual({ ok: false, code: 'signature_invalid' })
    const tampered = {
      ...release.signedManifest,
      manifest: { ...release.signedManifest.manifest, version: '9.9.9' },
    }
    expect(
      verifyCortanaArtifact({ ...release, signedManifest: tampered, trustedKeys: [release.key] })
    ).toEqual({ ok: false, code: 'signature_invalid' })
    writeFileSync(release.artifactPath, 'swapped')
    expect(verifyCortanaArtifact({ ...release, trustedKeys: [release.key] })).toEqual({
      ok: false,
      code: 'artifact_mismatch',
    })
    expect(
      verifyCortanaArtifact({
        ...release,
        artifactPath: join(tempRoot(), 'missing'),
        trustedKeys: [release.key],
      })
    ).toEqual({ ok: false, code: 'artifact_unreadable' })
  })

  test('a manifest that is not local, not optional, or has unknown fields is refused', () => {
    const remote = fakeRelease({ transports: ['remote_broker'] })
    expect(verifyCortanaArtifact({ ...remote, trustedKeys: [remote.key] })).toEqual({
      ok: false,
      code: 'transport_not_local',
    })
    const required = fakeRelease({ required: true })
    expect(verifyCortanaArtifact({ ...required, trustedKeys: [required.key] })).toEqual({
      ok: false,
      code: 'manifest_invalid',
    })
    const release = fakeRelease()
    const extra = {
      ...release.signedManifest,
      manifest: { ...release.signedManifest.manifest, endpoint: 'https://example.com' },
    }
    expect(
      verifyCortanaArtifact({ ...release, signedManifest: extra, trustedKeys: [release.key] })
    ).toEqual({ ok: false, code: 'manifest_invalid' })
    const incompatible = fakeRelease({ provider_contract_version: 'cortana.provider.v2' })
    expect(verifyCortanaArtifact({ ...incompatible, trustedKeys: [incompatible.key] })).toEqual({
      ok: false,
      code: 'incompatible',
    })
  })
})

describe('installing, running and removing the add-on', () => {
  test('install is the opt-in: approved permissions only, files under addons/cortana', () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    expect(cortana.availability()).toBe('not_installed')
    expect(
      cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS.slice(0, 2) })
    ).toEqual({ ok: false, code: 'permissions_not_approved' })
    expect(existsSync(join(dataDir, 'addons'))).toBe(false)

    const installed = cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect(installed.ok).toBe(true)
    expect(cortana.availability()).toBe('installed')
    const root = join(dataDir, 'addons', 'cortana')
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(join(root, 'bin', 'cortana')).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(root, 'bin', 'cortana'))).toEqual(readFileSync(release.artifactPath))
    // Cortana's AddonInstallRecord, field for field.
    expect(JSON.parse(readFileSync(join(root, 'install.json'), 'utf8'))).toEqual({
      contract_version: 'cortana.addon.v1',
      entry_id: 'adea.addon.cortana',
      version: '0.0.0-test',
      manifest_digest: cortanaManifestDigest(release.signedManifest.manifest),
      approved_permissions: ALL_PERMISSIONS,
      activation: 'installed',
      installed_at: '2026-10-31T12:00:00Z',
      updated_at: '2026-10-31T12:00:00Z',
    })
    expect(statSync(join(root, 'install.json')).mode & 0o777).toBe(0o600)

    // The same release again is a no-op; a different one waits for the verified update path.
    expect(cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS }).ok).toBe(true)
    const newer = fakeRelease({ version: '0.0.1-test' })
    const { host: other } = host(dataDir, newer.key)
    expect(other.install({ ...newer, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'already_installed_different_version',
    })
  })

  test('activate provisions the lane and supervises cortana serve --addon-root', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    const activated = await cortana.activate({ lanes: [LANE] })
    expect(activated.ok).toBe(true)
    if (!activated.ok) return
    const root = join(dataDir, 'addons', 'cortana')
    expect(activated.value).toEqual([
      {
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        scopeDigest: LANE.scopeDigest,
        contextEndpoint: 'http://127.0.0.1:47331/v1/provider/local/context',
        principalRef: 'adea-agent-ws-1',
        agentToken: 'token-1',
        approverRef: 'adea-agent-hq-ws-1',
        approverToken: 'token-2',
      },
    ])
    expect(cortana.availability()).toBe('active')
    expect(adapter.launched).toEqual([
      {
        argv: [
          join(root, 'bin', 'cortana'),
          '--config',
          join(root, 'config.toml'),
          'serve',
          '--addon-root',
          dataDir,
          '--address',
          '127.0.0.1:47331',
          '--no-web',
        ],
        env: { CORTANA_ADDON_AGENT_TOKEN_0: 'token-1', CORTANA_ADDON_APPROVER_TOKEN_0: 'token-2' },
        cwd: root,
      },
    ])
    // Tokens reach Cortana through its environment only; the disk holds variable names.
    const config = readFileSync(join(root, 'config.toml'), 'utf8')
    expect(config).toContain(`data_dir = ${JSON.stringify(join(root, 'store'))}`)
    expect(config).toContain('token_env = "CORTANA_ADDON_AGENT_TOKEN_0"')
    expect(config).not.toContain('token-1')
    const lane = JSON.parse(readFileSync(join(root, 'state', 'lane.json'), 'utf8'))
    expect(lane.contract_version).toBe('cortana.local-lane.v1')
    expect(lane.bindings).toEqual([
      {
        mapping: {
          contract_version: 'cortana.integration.v1',
          // Cortana's ExternalWorkspaceMapping::new id for these three ids.
          mapping_id: `map_${createHash('sha256')
            .update(
              '{"consumer_id":"adea-agent-hq","cortana_project_id":"proj-1","external_workspace_id":"ws-1"}'
            )
            .digest('hex')
            .slice(0, 24)}`,
          consumer_id: 'adea-agent-hq',
          external_workspace_id: 'ws-1',
          cortana_project_id: 'proj-1',
          capability_ref: 'capability-ws-1',
          permitted_acl: ['proj-1'],
          status: 'active',
          revision: 2,
          created_at: '2026-10-31T12:00:00Z',
          updated_at: '2026-10-31T12:00:00Z',
          approved_by: 'owner-1',
        },
        consumer_scope_digest: LANE.scopeDigest,
      },
    ])
    expect(
      lane.principals.map((p: { principal_id: string; role: string }) => [p.principal_id, p.role])
    ).toEqual([
      ['adea-agent-ws-1', 'query_and_memory'],
      ['adea-agent-hq-ws-1', 'integration_admin'],
    ])

    // The co-located control plane is pointed at the lane on loopback.
    const access = cortana.access('ws-1')!
    const env = piHostEnvironment({
      dataDir: join(dataDir, 'pi'),
      port: 47100,
      pairing: {
        controlPlaneWorkspaceId: 'ws-1',
        assertionIssuer: 'adea',
        runtimeNodeRefId: 'node',
        relay: { principalId: 'p', primaryDeviceId: 'd', primarySigningPublicKey: 'k' },
      } as never,
      localServicePublicKey: 'pub',
      cortana: access,
      inherited: {},
    })
    expect(env).toMatchObject({
      CORTANA_CONTEXT_ENDPOINT: 'http://127.0.0.1:47331/v1/provider/local/context',
      CORTANA_CONTEXT_PRINCIPAL_REF: 'adea-agent-ws-1',
      CORTANA_CONTEXT_PROJECT_REF: 'proj-1',
      CORTANA_CONTEXT_SCOPE_DIGEST: LANE.scopeDigest,
    })
    expect(Object.values(env)).not.toContain('token-1')
    expect(env.PI_HOST_MACHINE).toBe('desktop')

    // The agent token goes over stdin, raw, only while the add-on runs.
    const identity = {
      hostSecret: 'host-secret',
      relaySecrets: { signingSeed: 'seed', encryptionPrivateKey: 'enc' },
      contentKeySeed: 'content',
    } as never
    const pairing = {
      runtimeNodeRefId: 'node',
      relay: { principalId: 'p', primaryDeviceId: 'd', primarySigningPublicKey: 'k' },
    } as never
    const withLane = JSON.parse(piHostSecrets(identity, pairing, access))
    expect(withLane.CORTANA_CONTEXT_TOKEN).toBe('token-1')
    expect(withLane.CORTANA_CONTEXT_TOKEN.startsWith('Bearer')).toBe(false)
    expect(Object.values(withLane)).not.toContain('token-2')
    expect(JSON.parse(piHostSecrets(identity, pairing))).not.toHaveProperty('CORTANA_CONTEXT_TOKEN')

    await cortana.stop()
    expect(cortana.access('ws-1')).toBeDefined()
    await cortana.deactivate()
    expect(cortana.access('ws-1')).toBeUndefined()
  })

  test('the Pi host launch carries the machine kind and the lane token on stdin', () => {
    const bundle = join(tempRoot(), 'pi-host.js')
    writeFileSync(bundle, 'export {}')
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const identity = {
      hostSecret: 'host-secret',
      localServicePublicKey: 'pub',
      relaySecrets: { signingSeed: 'seed', encryptionPrivateKey: 'enc' },
      contentKeySeed: 'content',
    } as never
    const pairing = {
      controlPlaneWorkspaceId: 'ws-1',
      assertionIssuer: 'adea',
      runtimeNodeRefId: 'node',
      relay: { principalId: 'p', primaryDeviceId: 'd', primarySigningPublicKey: 'k' },
    } as never
    const cortana = {
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      scopeDigest: LANE.scopeDigest,
      contextEndpoint: 'http://127.0.0.1:3211/v1/provider/local/context',
      principalRef: 'adea-agent-ws-1',
      agentToken: 'agent-token',
      approverRef: 'adea-agent-hq-ws-1',
      approverToken: 'approver-token',
    }
    const launches: Array<{ env: Record<string, string>; stdin: string }> = []
    const piHost = startPiHost({
      bundle: { path: bundle, sha256 },
      dataDir: join(tempRoot(), 'data'),
      port: 3210,
      pairing,
      identity,
      cortana,
      runtime: '/Applications/Adea.app/bun',
      spawn: (_argv, env, stdin) => {
        launches.push({ env, stdin })
        return { exited: new Promise<number>(() => {}), kill: () => {} }
      },
      fetchImpl: (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
      setTimer: () => 0,
      clearTimer: () => undefined,
    })
    expect(launches).toHaveLength(1)
    expect(launches[0]!.env.PI_HOST_MACHINE).toBe('desktop')
    expect(launches[0]!.env.CORTANA_CONTEXT_ENDPOINT).toBe(cortana.contextEndpoint)
    expect(Object.values(launches[0]!.env)).not.toContain('agent-token')
    expect(JSON.parse(launches[0]!.stdin).CORTANA_CONTEXT_TOKEN).toBe('agent-token')
    expect(launches[0]!.stdin).not.toContain('approver-token')
    piHost.stop()
  })

  test('an add-on left active resumes on its provisioned lanes at shell start', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const first = host(dataDir, release.key)
    first.host.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect(await first.host.resume()).toBeNull()
    await first.host.activate({ lanes: [LANE] })
    await first.host.stop()

    const next = host(dataDir, release.key)
    const resumed = await next.host.resume()
    expect(resumed?.ok).toBe(true)
    expect(next.host.access('ws-1')?.scopeDigest).toBe(LANE.scopeDigest)
    expect(next.adapter.launched).toHaveLength(1)
    await next.host.deactivate()
    expect(next.host.availability()).toBe('disabled')
    expect(next.host.access('ws-1')).toBeUndefined()
    expect(await next.host.resume()).toBeNull()
  })

  test('a vanished process is restarted by the supervision engine', async () => {
    const release = fakeRelease()
    const { host: cortana, adapter } = host(tempRoot(), release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    await cortana.activate({ lanes: [LANE] })
    expect(adapter.launched).toHaveLength(1)
    adapter.live.clear()
    await cortana.observe()
    expect(adapter.launched).toHaveLength(2)
    await cortana.stop()
  })

  test('a swapped binary fails activation closed', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    writeFileSync(join(dataDir, 'addons', 'cortana', 'bin', 'cortana'), 'tampered')
    expect(await cortana.activate({ lanes: [LANE] })).toEqual({
      ok: false,
      code: 'integrity_failure',
    })
    expect(adapter.launched).toHaveLength(0)
    expect(cortana.availability()).toBe('installed')
  })

  test('a lane with a malformed id or scope digest is refused before anything runs', async () => {
    const release = fakeRelease()
    const { host: cortana, adapter } = host(tempRoot(), release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect(await cortana.activate({ lanes: [{ ...LANE, workspaceId: '../ws' }] })).toEqual({
      ok: false,
      code: 'lane_invalid',
    })
    expect(await cortana.activate({ lanes: [{ ...LANE, scopeDigest: 'sha256:zz' }] })).toEqual({
      ok: false,
      code: 'lane_invalid',
    })
    expect(adapter.launched).toHaveLength(0)
  })

  test('Agent HQ decides as the approver, then the approval is applied', async () => {
    const release = fakeRelease()
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      calls.push({
        url,
        method: init.method ?? 'GET',
        auth: headers.get('authorization'),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      })
      return Response.json(url.endsWith('memory-proposals') ? [] : { record: {} })
    }) as typeof fetch
    const { host: cortana } = host(tempRoot(), release.key, { fetchImpl })
    await expect(cortana.proposals.list('ws-1')).rejects.toThrow('cortana_add_on_inactive')
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    await cortana.activate({ lanes: [LANE] })

    expect(await cortana.proposals.list('ws-1')).toEqual([])
    const decision = {
      proposal_id: 'prop_1',
      proposal_digest: 'b'.repeat(64),
      decision: 'approved' as const,
      approver_ref: 'adea-agent-hq-ws-1',
      approval_ref: 'agent-hq:approval-1',
    }
    await cortana.proposals.decide('ws-1', decision)
    await cortana.proposals.decide('ws-1', { ...decision, decision: 'rejected' })
    await cortana.proposals.reconcile('ws-1', 'prop_1')
    expect(calls.map((call) => [call.method, call.url, call.auth])).toEqual([
      ['GET', 'http://127.0.0.1:47331/v1/provider/local/memory-proposals', 'Bearer token-2'],
      [
        'POST',
        'http://127.0.0.1:47331/v1/provider/local/memory-proposals/prop_1/decision',
        'Bearer token-2',
      ],
      [
        'POST',
        'http://127.0.0.1:47331/v1/provider/local/memory-proposals/prop_1/apply',
        'Bearer token-2',
      ],
      [
        'POST',
        'http://127.0.0.1:47331/v1/provider/local/memory-proposals/prop_1/decision',
        'Bearer token-2',
      ],
      [
        'POST',
        'http://127.0.0.1:47331/v1/provider/local/memory-proposals/prop_1/reconcile',
        'Bearer token-2',
      ],
    ])
    expect(calls[1]!.body).toEqual(decision)

    // An approval in anyone else's name, or for another workspace, never leaves the shell.
    await expect(
      cortana.proposals.decide('ws-1', { ...decision, approver_ref: 'adea-agent-ws-1' })
    ).rejects.toThrow('cortana_proposal_decision_invalid')
    await expect(cortana.proposals.decide('ws-2', decision)).rejects.toThrow(
      'cortana_proposal_decision_invalid'
    )
    await expect(cortana.proposals.reconcile('ws-1', '../x')).rejects.toThrow(
      'cortana_proposal_invalid'
    )
    expect(calls).toHaveLength(5)
    await cortana.stop()
  })

  test('uninstall offers a memory export, then leaves no residue', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const exports: Array<readonly string[]> = []
    const { host: cortana, adapter } = host(dataDir, release.key, {
      runExport: async (argv) => {
        exports.push(argv)
        return '{"memories":[]}\n'
      },
    })
    mkdirSync(join(dataDir, 'adea'))
    writeFileSync(join(dataDir, 'adea', 'baseline.json'), '{}')
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    await cortana.activate({ lanes: [LANE] })
    const root = join(dataDir, 'addons', 'cortana')

    expect(
      await cortana.uninstall({ offerMemoryExport: async () => join(root, 'x.json') })
    ).toEqual({ ok: false, code: 'export_destination_invalid' })
    const destination = join(tempRoot(), 'cortana-memories.json')
    const removed = await cortana.uninstall({ offerMemoryExport: async () => destination })
    expect(removed).toEqual({
      ok: true,
      value: { removed: true, exportedTo: destination, residue: [] },
    })
    expect(exports).toEqual([
      [join(root, 'bin', 'cortana'), '--config', join(root, 'config.toml'), 'memory', 'export'],
    ])
    expect(readFileSync(destination, 'utf8')).toBe('{"memories":[]}\n')
    expect(adapter.live.size).toBe(0)
    expect(existsSync(join(dataDir, 'addons'))).toBe(false)
    // Agents work fully without it: the baseline is untouched.
    expect(readFileSync(join(dataDir, 'adea', 'baseline.json'), 'utf8')).toBe('{}')
    expect(cortana.availability()).toBe('not_installed')
    expect(cortana.access('ws-1')).toBeUndefined()
  })

  test('a failed export stops the removal; declining removes without one', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key, {
      runExport: async () => {
        throw new Error('boom')
      },
    })
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect(
      await cortana.uninstall({ offerMemoryExport: async () => join(tempRoot(), 'out.json') })
    ).toEqual({ ok: false, code: 'export_failed' })
    expect(cortana.availability()).toBe('installed')
    expect(await cortana.uninstall({ offerMemoryExport: async () => null })).toEqual({
      ok: true,
      value: { removed: true, exportedTo: null, residue: [] },
    })
    expect(existsSync(join(dataDir, 'addons'))).toBe(false)
  })
})

describe('the shell commands Agent HQ uses', () => {
  test('state, list, decide and reconcile answer only for the authorized active workspace', async () => {
    const dataDir = tempRoot()
    const calls: unknown[] = []
    const access = { approverRef: 'adea-agent-hq-ws-1' } as never
    const cortana = {
      access: (workspaceId: string) => (workspaceId === 'ws-1' ? access : undefined),
      proposals: {
        list: async (workspaceId: string) => (calls.push(['list', workspaceId]), []),
        decide: async (workspaceId: string, decision: unknown) => (
          calls.push(['decide', workspaceId, decision]),
          { record: {} }
        ),
        reconcile: async (workspaceId: string, proposalId: string) => (
          calls.push(['reconcile', workspaceId, proposalId]),
          { record: {} }
        ),
      },
    }
    let workspace = 'ws-1'
    const invoke = createCommandSurface(dataDir, {
      cortana: cortana as never,
      authorizedWorkspaceId: () => workspace,
    })
    expect(await invoke('cortana_add_on_state')).toEqual({
      ok: true,
      value: { active: true, approverRef: 'adea-agent-hq-ws-1' },
    })
    expect(await invoke('cortana_memory_proposals_list')).toEqual({ ok: true, value: [] })
    const decision = {
      proposal_id: 'prop_1',
      proposal_digest: 'b'.repeat(64),
      decision: 'approved',
      approver_ref: 'adea-agent-hq-ws-1',
      approval_ref: 'agent-hq:1',
    }
    expect((await invoke('cortana_memory_proposal_decide', { decision })).ok).toBe(true)
    expect(await invoke('cortana_memory_proposal_decide', { decision: 'x' })).toEqual({
      ok: false,
      error: 'cortana_proposal_decision_invalid',
    })
    expect((await invoke('cortana_memory_proposal_reconcile', { proposalId: 'prop_1' })).ok).toBe(
      true
    )
    expect(calls).toEqual([
      ['list', 'ws-1'],
      ['decide', 'ws-1', decision],
      ['reconcile', 'ws-1', 'prop_1'],
    ])

    workspace = 'ws-2'
    expect(await invoke('cortana_add_on_state')).toEqual({ ok: true, value: { active: false } })
    expect(await invoke('cortana_memory_proposals_list')).toEqual({
      ok: false,
      error: 'cortana_add_on_inactive',
    })
    const bare = createCommandSurface(dataDir)
    expect(await bare('cortana_add_on_state')).toEqual({ ok: true, value: { active: false } })
  })
})

/** Cortana's pinned `AddonManifest::current("1.2.3", "a" * 64).digest()` vector. */
const CORTANA_MANIFEST_PARITY_DIGEST =
  '6d358d00cb51d046e1918783a7af249071db1be8051b62c0622ee1c0be8f71c5'
