// The Cortana App Library add-on, desktop host side (ADR 0019, cortana#2336): a fake signed
// release under a test key verifies, installs under addons/cortana, provisions the loopback lane,
// runs `cortana serve --addon-root` under the M10 supervision engine, answers Agent HQ's proposal
// calls as the approver, and uninstalls with an offered memory export and no residue.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import * as fs from 'node:fs'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  cortanaManifestDigest,
  sha256File,
  verifyCortanaArtifact,
  type CortanaAddOnManifest,
  type CortanaReleaseKey,
  CORTANA_RELEASE_KEYS,
} from '../shell/src/cortana-add-on/artifact'
import { cortanaAddOnAssetNames, withCortanaRelease } from '../shell/src/cortana-add-on/download'
import {
  compareCortanaVersions,
  cortanaScopeDigest,
  createCortanaAddOnHost,
  type CortanaWorkspaceLane,
} from '../shell/src/cortana-add-on/host'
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

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
/** Cortana's ExternalWorkspaceMapping::new id for LANE. */
const MAPPING_1 = `map_${createHash('sha256')
  .update(
    '{"consumer_id":"adea-agent-hq","cortana_project_id":"proj-1","external_workspace_id":"ws-1"}'
  )
  .digest('hex')
  .slice(0, 24)}`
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
    for (const contents of ['fake cortana', Buffer.alloc(128 * 1024 + 17, 0x5a)]) {
      const release = fakeRelease({}, contents)
      const result = verifyCortanaArtifact({ ...release, trustedKeys: [release.key] })
      expect(result.ok).toBe(true)
    }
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

  test('the app trusts exactly the published release key, the same one workspace-ui trusts', () => {
    expect(CORTANA_RELEASE_KEYS).toEqual([
      { keyId: 'cortana-addon-2026', publicKey: 'Wd+mPODqfIrxsHco29Ib1rmR02xKvvMnhmPEOdesHXU=' },
    ])
    const ui = readFileSync(
      new URL('../../../packages/workspace-ui/src/cortana-add-on.ts', import.meta.url),
      'utf8'
    )
    for (const { keyId, publicKey } of CORTANA_RELEASE_KEYS)
      expect(ui).toContain(`{ keyId: '${keyId}', publicKey: '${publicKey}' }`)
    expect(verifyCortanaArtifact(fakeRelease())).toEqual({ ok: false, code: 'untrusted_key' })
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

describe('the artifact digest', () => {
  test('an unchanged file is hashed once; a change hidden behind its old times is hashed again', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cortana-digest-'))
    roots.push(directory)
    const path = join(directory, 'cortana')
    writeFileSync(path, Buffer.alloc(1024 * 1024, 1))
    const first = sha256File(path)
    expect(first).toBe(createHash('sha256').update(readFileSync(path)).digest('hex'))
    const read = spyOn(fs, 'readSync')
    let reads = 0
    try {
      for (let index = 0; index < 3; index += 1) expect(sha256File(path)).toBe(first)
      reads = read.mock.calls.length
    } finally {
      read.mockRestore()
    }
    // Before: each check read the whole file again (16 reads of 64 KiB each time).
    expect(reads).toBe(0)
    const { atime, mtime } = statSync(path)
    writeFileSync(path, Buffer.alloc(1024 * 1024, 2))
    utimesSync(path, atime, mtime)
    expect(sha256File(path)).toBe(createHash('sha256').update(readFileSync(path)).digest('hex'))
    expect(sha256File(path)).not.toBe(first)
    rmSync(path)
    expect(sha256File(path)).toBeNull()
  })
})

describe('installing, running and removing the add-on', () => {
  test('install is the opt-in: approved permissions only, files under addons/cortana', async () => {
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

    const windows = host(tempRoot(), release.key, { platform: 'win32', arch: 'x64' })
    expect(windows.host.install({ ...release, approvedPermissions: ALL_PERMISSIONS }).ok).toBe(true)
    expect(windows.host.paths.executable).toBe(join(windows.host.paths.root, 'bin', 'cortana.exe'))
    try {
      expect((await windows.host.activate({ lanes: [LANE] })).ok).toBe(true)
      expect(windows.adapter.launched[0]!.argv[0]).toBe(windows.host.paths.executable)
    } finally {
      await windows.host.stop()
    }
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
        mappingRef: MAPPING_1,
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
        env: {
          CORTANA_ADDON_AGENT_TOKEN_0: 'token-1',
          CORTANA_ADDON_APPROVER_TOKEN_0: 'token-2',
          // Cortana stops itself once this shell is gone, even if the shell never signals it.
          CORTANA_ADDON_PARENT_PID: String(process.pid),
        },
        cwd: root,
        // Cortana's own output is kept for the owner and testers, next to the add-on.
        logFile: join(root, 'logs', 'cortana.log'),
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
        assertionIssuer: 'https://relay.example/rnr_test',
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
      // Agents name the mapping when they propose a memory.
      CORTANA_CONTEXT_MAPPING_REF: MAPPING_1,
    })
    expect(Object.values(env)).not.toContain('token-1')
    expect(env.PI_HOST_MACHINE).toBe('desktop')
    expect(env.CONTROL_PLANE_SERVICE_AUTH_ISSUER).toBe('https://relay.example/')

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
      assertionIssuer: 'https://relay.example/rnr_test',
      runtimeNodeRefId: 'node',
      relay: { principalId: 'p', primaryDeviceId: 'd', primarySigningPublicKey: 'k' },
    } as never
    const cortana = {
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      scopeDigest: LANE.scopeDigest,
      contextEndpoint: 'http://127.0.0.1:3211/v1/provider/local/context',
      mappingRef: MAPPING_1,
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
    expect(launches[0]!.env.CONTROL_PLANE_SERVICE_AUTH_ISSUER).toBe('https://relay.example/')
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

  test('reinstalling a damaged add-on sets its old files aside, and a refused release puts them back', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    const request = { ...release, approvedPermissions: ALL_PERMISSIONS }
    cortana.install(request)
    // Only damage is replaced this way: a working memory never moves.
    expect(await cortana.reinstall(request)).toEqual({ ok: false, code: 'not_damaged' })
    const root = join(dataDir, 'addons', 'cortana')
    writeFileSync(join(root, 'store', 'memory.db'), 'remembered')
    writeFileSync(join(root, 'install.json'), '{')
    expect(cortana.availability()).toBe('corrupt')

    expect(await cortana.reinstall({ ...request, approvedPermissions: [] })).toEqual({
      ok: false,
      code: 'permissions_not_approved',
    })
    expect(readdirSync(join(dataDir, 'addons'))).toEqual(['cortana'])
    expect(readFileSync(join(root, 'store', 'memory.db'), 'utf8')).toBe('remembered')

    const again = await cortana.reinstall(request)
    if (!again.ok) throw new Error(again.code)
    expect(dirname(again.value.keptAt)).toBe(join(dataDir, 'addons'))
    expect(readFileSync(join(again.value.keptAt, 'store', 'memory.db'), 'utf8')).toBe('remembered')
    expect(existsSync(join(root, 'store', 'memory.db'))).toBe(false)
    expect(cortana.availability()).toBe('installed')
    // Removing the new one leaves the old memory alone.
    expect((await cortana.uninstall()).ok).toBe(true)
    expect(existsSync(join(again.value.keptAt, 'store', 'memory.db'))).toBe(true)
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

  test('an export a damaged add-on cannot make stops the removal, memories kept', async () => {
    for (const damaged of ['install.json', join('bin', 'cortana')]) {
      const release = fakeRelease()
      const dataDir = tempRoot()
      const { host: cortana } = host(dataDir, release.key, { runExport: async () => '{}' })
      cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
      const root = join(dataDir, 'addons', 'cortana')
      writeFileSync(join(root, 'store', 'memory.db'), 'memories')
      writeFileSync(join(root, damaged), '')
      expect(
        await cortana.uninstall({ offerMemoryExport: async () => join(tempRoot(), 'out.json') })
      ).toEqual({ ok: false, code: 'export_failed' })
      expect(readFileSync(join(root, 'store', 'memory.db'), 'utf8')).toBe('memories')
      expect((await cortana.uninstall()).ok).toBe(true)
    }
  })

  test('mappings that cannot be read are kept beside the ones that replace them', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    const state = join(dataDir, 'addons', 'cortana', 'state')
    writeFileSync(join(state, 'lane.json'), '{"bindings":[{"mapping"')
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    const [kept] = readdirSync(state).filter((name) => name.startsWith('lane.json.corrupt-'))
    expect(readFileSync(join(state, kept!), 'utf8')).toBe('{"bindings":[{"mapping"')
    expect(cortana.mappedLanes()).toEqual([LANE])
    await cortana.deactivate()
  })
})

describe('updating the add-on in place', () => {
  /** Two releases under one key: the installed one and a newer one. */
  function releases(newer: Partial<CortanaAddOnManifest> = { version: '1.1.0' }) {
    const signer = releaseSigner()
    const current = fakeRelease({ version: '1.0.0' }, '#!/bin/sh\necho cortana 1.0.0\n', signer)
    const next = fakeRelease(newer, '#!/bin/sh\necho cortana 1.1.0\n', signer)
    return { key: signer.key, signer, current, next }
  }
  const STORE_FILE = ['store', 'memory.db'] as const

  test('release versions order by number, a dev build before its release', () => {
    expect(compareCortanaVersions('0.73.0', '0.72.1')).toBe(1)
    expect(compareCortanaVersions('0.72.10', '0.72.9')).toBe(1)
    expect(compareCortanaVersions('0.73.0-dev.2', '0.73.0-dev.10')).toBe(-1)
    expect(compareCortanaVersions('0.73.0-dev.9', '0.73.0')).toBe(-1)
    expect(compareCortanaVersions('0.73.0', '0.73.0-dev.9')).toBe(1)
    expect(compareCortanaVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareCortanaVersions('1.0', '1.0.0')).toBeNull()
    expect(compareCortanaVersions('1.0.0-beta.1', '1.0.0')).toBeNull()
  })

  test('a running add-on moves to the newer release and keeps its store, lane and mapping', async () => {
    const { key, current, next } = releases()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, key)
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    const root = cortana.paths.root
    writeFileSync(join(root, ...STORE_FILE), 'memories')
    const lane = readFileSync(cortana.paths.lane, 'utf8')
    const installedAt = JSON.parse(readFileSync(cortana.paths.install, 'utf8')).installed_at

    const updated = await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })
    expect(updated.ok).toBe(true)
    expect(cortana.installedVersion()).toBe('1.1.0')
    expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(next.artifactPath))
    expect(statSync(cortana.paths.executable).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(cortana.paths.signedManifest, 'utf8'))).toEqual(
      next.signedManifest
    )
    expect(JSON.parse(readFileSync(cortana.paths.install, 'utf8'))).toMatchObject({
      version: '1.1.0',
      manifest_digest: cortanaManifestDigest(next.signedManifest.manifest),
      activation: 'active',
      installed_at: installedAt,
    })
    // The owner's data is untouched: the store, the mapping, and the lane the release runs on.
    expect(readFileSync(join(root, ...STORE_FILE), 'utf8')).toBe('memories')
    expect(
      readFileSync(cortana.paths.lane, 'utf8').replace(/"(created|updated)_at": "[^"]+"/g, '')
    ).toBe(lane.replace(/"(created|updated)_at": "[^"]+"/g, ''))
    expect(cortana.mappedLanes()).toEqual([LANE])
    expect(cortana.availability()).toBe('active')
    expect(cortana.access('ws-1')?.scopeDigest).toBe(LANE.scopeDigest)
    // The old process stopped, the new one runs; nothing staged is left behind.
    expect(adapter.launched).toHaveLength(2)
    expect(adapter.live.size).toBe(1)
    expect(existsSync(cortana.paths.update)).toBe(false)

    // The same release again is a no-op.
    expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(true)
    expect(adapter.launched).toHaveLength(2)
    await cortana.stop()
  })

  test('an add-on that is not running is updated without starting it', async () => {
    const { key, current, next } = releases()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, key)
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(true)
    expect(cortana.availability()).toBe('installed')
    expect(cortana.installedVersion()).toBe('1.1.0')
    expect(adapter.launched).toHaveLength(0)
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    await cortana.stop()
  })

  test('a release that is not verified, approved or newer is refused and changes nothing', async () => {
    const { key, current, next, signer } = releases()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, key)
    expect(await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'not_installed',
    })
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    await cortana.activate({ lanes: [LANE] })
    const before = readFileSync(cortana.paths.executable)
    const refusals: Array<[Parameters<typeof cortana.update>[0], string]> = [
      [{ ...next, approvedPermissions: ALL_PERMISSIONS.slice(1) }, 'permissions_not_approved'],
      // Signed by another key that claims the trusted key id.
      [
        { ...fakeRelease({ version: '1.1.0' }), approvedPermissions: ALL_PERMISSIONS },
        'signature_invalid',
      ],
      // The bytes are not the ones the manifest signs.
      [
        { ...next, artifactPath: current.artifactPath, approvedPermissions: ALL_PERMISSIONS },
        'artifact_mismatch',
      ],
    ]
    for (const [request, code] of refusals)
      expect(await cortana.update(request)).toEqual({ ok: false, code })
    // An older release, another build of the same version, or a version that is not Cortana's
    // release form is never an update.
    for (const version of ['1.0.0', '0.9.0', '1.0.0-dev.4', 'not-a-version']) {
      const candidate = fakeRelease({ version }, `build ${version}`, signer)
      expect(await cortana.update({ ...candidate, approvedPermissions: ALL_PERMISSIONS })).toEqual({
        ok: false,
        code: 'update_not_newer',
      })
    }
    // A tampered install is never adopted by an update.
    writeFileSync(cortana.paths.executable, 'tampered')
    expect(await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'integrity_failure',
    })
    writeFileSync(cortana.paths.executable, before)
    // Every refusal left the running release running, and nothing staged behind.
    expect(cortana.installedVersion()).toBe('1.0.0')
    expect(cortana.availability()).toBe('active')
    expect(existsSync(cortana.paths.update)).toBe(false)
    expect(adapter.live.size).toBe(1)
    await cortana.stop()
  })

  test('a release that fails to start is rolled back, store and all, and the old one runs again', async () => {
    const { key, current, next } = releases()
    const dataDir = tempRoot()
    const newBytes = readFileSync(next.artifactPath)
    const created = host(dataDir, key, {
      adapter: (commands) => {
        const inner = fakeAdapter().factory(commands)
        return {
          ...inner,
          async spawn(spec: { id: string }, generation: number) {
            const executable = commands[spec.id]!.argv[0]!
            if (readFileSync(executable).equals(newBytes)) {
              // The new release migrates the store, then dies before it serves.
              writeFileSync(join(dataDir, 'addons', 'cortana', ...STORE_FILE), 'migrated')
              throw new Error('exited during startup')
            }
            return inner.spawn(spec as never, generation as never)
          },
        } as never
      },
    })
    const cortana = created.host
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    writeFileSync(join(cortana.paths.root, ...STORE_FILE), 'memories')
    const record = readFileSync(cortana.paths.install, 'utf8')

    expect(await cortana.update({ ...next, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'update_rolled_back',
    })
    expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(current.artifactPath))
    expect(JSON.parse(readFileSync(cortana.paths.signedManifest, 'utf8'))).toEqual(
      current.signedManifest
    )
    expect(readFileSync(cortana.paths.install, 'utf8')).toBe(record)
    expect(readFileSync(join(cortana.paths.root, ...STORE_FILE), 'utf8')).toBe('memories')
    expect(existsSync(cortana.paths.update)).toBe(false)
    expect(cortana.availability()).toBe('active')
    expect(cortana.access('ws-1')?.scopeDigest).toBe(LANE.scopeDigest)
    await cortana.stop()
  })

  test('an update the shell never finished is rolled back at the next start', async () => {
    const { key, current, next } = releases()
    const dataDir = tempRoot()
    const newBytes = readFileSync(next.artifactPath)
    // The shell quits while the new release is starting: its spawn never settles.
    const first = host(dataDir, key, {
      adapter: (commands) => {
        const inner = fakeAdapter().factory(commands)
        return {
          ...inner,
          spawn(spec: { id: string }, generation: number) {
            if (readFileSync(commands[spec.id]!.argv[0]!).equals(newBytes))
              return new Promise<never>(() => {})
            return inner.spawn(spec as never, generation as never)
          },
        } as never
      },
    })
    first.host.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    await first.host.activate({ lanes: [LANE] })
    writeFileSync(join(first.host.paths.root, ...STORE_FILE), 'memories')
    void first.host.update({ ...next, approvedPermissions: ALL_PERMISSIONS })
    const journalDeadline = Date.now() + 5_000
    while (!existsSync(join(first.host.paths.update, 'journal.json'))) {
      if (Date.now() > journalDeadline) throw new Error('timed out waiting for the update journal')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(readFileSync(first.host.paths.executable)).toEqual(newBytes)
    // A second window cannot act while the update owns the root.
    expect(await first.host.deactivate()).toEqual({ ok: false, code: 'update_in_progress' })

    const next2 = host(dataDir, key)
    const resumed = await next2.host.resume()
    expect(resumed?.ok).toBe(true)
    expect(next2.host.installedVersion()).toBe('1.0.0')
    expect(readFileSync(next2.host.paths.executable)).toEqual(readFileSync(current.artifactPath))
    expect(readFileSync(join(next2.host.paths.root, ...STORE_FILE), 'utf8')).toBe('memories')
    expect(existsSync(next2.host.paths.update)).toBe(false)
    expect(next2.adapter.launched).toHaveLength(1)
    await next2.host.stop()
  })

  test('half-finished staging with no journal is discarded, never adopted', async () => {
    const { key, current } = releases()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, key)
    cortana.install({ ...current, approvedPermissions: ALL_PERMISSIONS })
    mkdirSync(join(cortana.paths.update, 'next'), { recursive: true })
    writeFileSync(join(cortana.paths.update, 'next', 'cortana'), 'partial download')
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    expect(existsSync(cortana.paths.update)).toBe(false)
    expect(readFileSync(cortana.paths.executable)).toEqual(readFileSync(current.artifactPath))
    await cortana.stop()
  })
})

describe('the shell commands Agent HQ uses', () => {
  test('state, list, decide and reconcile answer only for the authorized active workspace', async () => {
    const dataDir = tempRoot()
    const calls: unknown[] = []
    const access = { approverRef: 'adea-agent-hq-ws-1' } as never
    const cortana = {
      access: (workspaceId: string) => (workspaceId === 'ws-1' ? access : undefined),
      availability: () => 'active',
      releaseKeyPublished: () => true,
      installedVersion: () => '1.2.3',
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
      value: {
        active: true,
        approverRef: 'adea-agent-hq-ws-1',
        availability: 'active',
        releaseKeyPublished: true,
        version: '1.2.3',
      },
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
    expect(await invoke('cortana_add_on_state')).toEqual({
      ok: true,
      value: { active: false, availability: 'active', releaseKeyPublished: true, version: '1.2.3' },
    })
    expect(await invoke('cortana_memory_proposals_list')).toEqual({
      ok: false,
      error: 'cortana_add_on_inactive',
    })
    const bare = createCommandSurface(dataDir)
    expect(await bare('cortana_add_on_state')).toEqual({
      ok: true,
      value: { active: false, availability: 'unavailable', releaseKeyPublished: false },
    })
  })
})

/** Cortana's pinned `AddonManifest::current("1.2.3", "a" * 64).digest()` vector. */
const CORTANA_MANIFEST_PARITY_DIGEST =
  '6d358d00cb51d046e1918783a7af249071db1be8051b62c0622ee1c0be8f71c5'

/** A fake Cortana feed: paths under https://adea.dev/releases/cortana/ and the bytes they serve. */
function fakeFeed(objects: Record<string, string | Buffer>) {
  const requested: string[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    requested.push(href)
    expect(init?.redirect).toBe('error')
    const path = href.replace('https://adea.dev/releases/cortana/', '')
    const body = objects[path]
    return body === undefined
      ? new Response('missing', { status: 404 })
      : new Response(typeof body === 'string' ? body : new Uint8Array(body), { status: 200 })
  }) as typeof fetch
  return { requested, fetchImpl }
}

type FeedAsset = { name: string; size: number; sha256: string }

function asset(name: string, bytes: string | Buffer): FeedAsset {
  return {
    name,
    size: Buffer.byteLength(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/** The feed objects of one published add-on release, with release.json listing both assets. */
function publishedRelease(
  release: ReturnType<typeof fakeRelease>,
  tag = 'v1.2.3',
  platform = 'macos-arm64'
) {
  const artifactName = `cortana-addon-${tag}-${platform}${platform === 'windows-x64' ? '.exe' : ''}`
  const manifestName = `${artifactName}.addon.json`
  const artifact = readFileSync(release.artifactPath)
  const manifest = JSON.stringify(release.signedManifest)
  const assets = [asset(artifactName, artifact), asset(manifestName, manifest)]
  const releaseJson = (listed: FeedAsset[] = assets) =>
    JSON.stringify({ tag, channel: 'daily', publishedAt: '2026-10-31T00:00:00Z', assets: listed })
  return {
    artifactName,
    manifestName,
    assets,
    releaseJson,
    objects: {
      [`${tag}/release.json`]: releaseJson(),
      [`${tag}/${artifactName}`]: artifact,
      [`${tag}/${manifestName}`]: manifest,
    } as Record<string, string | Buffer>,
  }
}

describe('downloading a Cortana add-on release', () => {
  test('both assets land in a private temp dir, are checked against release.json, then removed', async () => {
    const release = fakeRelease()
    const published = publishedRelease(release)
    const feed = fakeFeed(published.objects)
    const tempDir = tempRoot()
    let seen: { path?: string; mode?: number; dirMode?: number } = {}
    const result = await withCortanaRelease(
      { release: { tag: 'v1.2.3' }, artifact: true },
      { fetch: feed.fetchImpl, tempDir, platform: 'macos-arm64' },
      ({ tag, signedManifest, artifactPath }) => {
        expect(tag).toBe('v1.2.3')
        expect(signedManifest).toEqual(release.signedManifest)
        seen = {
          path: artifactPath,
          mode: statSync(artifactPath!).mode & 0o777,
          dirMode: statSync(join(artifactPath!, '..')).mode & 0o777,
        }
        return readFileSync(artifactPath!, 'utf8')
      }
    )
    expect(result).toEqual({ ok: true, value: readFileSync(release.artifactPath, 'utf8') })
    expect(seen.path?.startsWith(tempDir)).toBe(true)
    expect(seen.path?.endsWith('/cortana-addon-v1.2.3-macos-arm64')).toBe(true)
    expect(seen.mode).toBe(0o600)
    expect(seen.dirMode).toBe(0o700)
    expect(readdirSync(tempDir)).toEqual([])
    expect(feed.requested).toEqual([
      'https://adea.dev/releases/cortana/v1.2.3/release.json',
      'https://adea.dev/releases/cortana/v1.2.3/cortana-addon-v1.2.3-macos-arm64.addon.json',
      'https://adea.dev/releases/cortana/v1.2.3/cortana-addon-v1.2.3-macos-arm64',
    ])
  })

  test('asset names match the release lane exactly, .exe on Windows', () => {
    expect(cortanaAddOnAssetNames('v1.2.3', 'linux-x64')).toEqual({
      artifact: 'cortana-addon-v1.2.3-linux-x64',
      manifest: 'cortana-addon-v1.2.3-linux-x64.addon.json',
    })
    expect(cortanaAddOnAssetNames('v1.3.0-dev.4', 'windows-x64')).toEqual({
      artifact: 'cortana-addon-v1.3.0-dev.4-windows-x64.exe',
      manifest: 'cortana-addon-v1.3.0-dev.4-windows-x64.exe.addon.json',
    })
  })

  test('bytes that differ from the listed SHA-256 or size are refused and removed', async () => {
    const release = fakeRelease()
    const published = publishedRelease(release)
    const tampered = { ...published.objects, [`v1.2.3/${published.artifactName}`]: 'x'.repeat(30) }
    const longer = {
      ...published.objects,
      [`v1.2.3/${published.artifactName}`]: Buffer.concat([
        readFileSync(release.artifactPath),
        Buffer.from('extra'),
      ]),
    }
    const shorterListing = {
      ...published.objects,
      'v1.2.3/release.json': published.releaseJson([
        { ...published.assets[0]!, size: published.assets[0]!.size - 1 },
        published.assets[1]!,
      ]),
    }
    const manifestDigest = {
      ...published.objects,
      'v1.2.3/release.json': published.releaseJson([
        published.assets[0]!,
        { ...published.assets[1]!, sha256: 'f'.repeat(64) },
      ]),
    }
    for (const objects of [tampered, longer, shorterListing, manifestDigest]) {
      const tempDir = tempRoot()
      let used = false
      const result = await withCortanaRelease(
        { release: { tag: 'v1.2.3' }, artifact: true },
        { fetch: fakeFeed(objects).fetchImpl, tempDir, platform: 'macos-arm64' },
        () => (used = true)
      )
      expect(result).toEqual({ ok: false, code: 'asset_mismatch' })
      expect(used).toBe(false)
      expect(readdirSync(tempDir)).toEqual([])
    }
  })

  test('an asset release.json does not list, or the feed does not serve, is refused', async () => {
    const release = fakeRelease()
    const published = publishedRelease(release)
    const unlisted = {
      ...published.objects,
      'v1.2.3/release.json': published.releaseJson([published.assets[1]!]),
    }
    const unserved = { ...published.objects }
    delete unserved[`v1.2.3/${published.artifactName}`]
    const otherPlatform = publishedRelease(release, 'v1.2.3', 'linux-x64').objects
    for (const objects of [unlisted, unserved, otherPlatform]) {
      const tempDir = tempRoot()
      expect(
        await withCortanaRelease(
          { release: { tag: 'v1.2.3' }, artifact: true },
          { fetch: fakeFeed(objects).fetchImpl, tempDir, platform: 'macos-arm64' },
          () => true
        )
      ).toEqual({ ok: false, code: 'asset_missing' })
      expect(readdirSync(tempDir)).toEqual([])
    }

    // A connection can fail after headers arrive, for either the manifest or executable.
    for (const name of [published.manifestName, published.artifactName]) {
      const tempDir = tempRoot()
      const feed = fakeFeed(published.objects)
      const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).endsWith('/' + name))
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1]))
              },
              pull(controller) {
                controller.error(new Error('connection reset'))
              },
            })
          )
        return feed.fetchImpl(input, init)
      }) as typeof fetch
      let used = false
      expect(
        await withCortanaRelease(
          { release: { tag: 'v1.2.3' }, artifact: true },
          { fetch: fetchImpl, tempDir, platform: 'macos-arm64' },
          () => (used = true)
        )
      ).toEqual({ ok: false, code: 'release_unavailable' })
      expect(used).toBe(false)
      expect(readdirSync(tempDir)).toEqual([])
    }

    // No release at that tag, or a release.json for another tag.
    const wrongTag = { 'v1.2.3/release.json': publishedRelease(release, 'v1.2.4').releaseJson() }
    for (const objects of [{}, wrongTag]) {
      expect(
        await withCortanaRelease(
          { release: { tag: 'v1.2.3' }, artifact: false },
          { fetch: fakeFeed(objects).fetchImpl, tempDir: tempRoot(), platform: 'macos-arm64' },
          () => true
        )
      ).toEqual({ ok: false, code: 'release_unavailable' })
    }
  })

  test('a download that stops sending fails at the stall limit, a slow one goes on', async () => {
    const release = fakeRelease()
    const published = publishedRelease(release)
    const feed = fakeFeed(published.objects)
    const bytes = readFileSync(release.artifactPath)
    const serving = (stalls: boolean) =>
      (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!String(input).endsWith('/' + published.artifactName))
          return feed.fetchImpl(input, init)
        let sent = 0
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                if (stalls && sent > 0) return new Promise<void>(() => {})
                await Bun.sleep(60)
                const size = Math.ceil(bytes.length / 4)
                controller.enqueue(bytes.subarray(sent, sent + size))
                sent += size
                if (sent >= bytes.length) controller.close()
              },
            },
            { highWaterMark: 0 }
          )
        )
      }) as typeof fetch
    const download = (stalls: boolean) => {
      const tempDir = tempRoot()
      return withCortanaRelease(
        { release: { tag: 'v1.2.3' }, artifact: true },
        { fetch: serving(stalls), tempDir, platform: 'macos-arm64', stallMs: 200 },
        () => true
      ).then((result) => ({ result, left: readdirSync(tempDir) }))
    }
    expect(await download(true)).toEqual({
      result: { ok: false, code: 'release_unavailable' },
      left: [],
    })
    expect(await download(false)).toEqual({ result: { ok: true, value: true }, left: [] })
  })

  test('the temp dir is removed when the hand-off throws', async () => {
    const release = fakeRelease()
    const tempDir = tempRoot()
    await expect(
      withCortanaRelease(
        { release: { tag: 'v1.2.3' }, artifact: true },
        {
          fetch: fakeFeed(publishedRelease(release).objects).fetchImpl,
          tempDir,
          platform: 'macos-arm64',
        },
        () => {
          throw new Error('untrusted_key')
        }
      )
    ).rejects.toThrow('untrusted_key')
    expect(readdirSync(tempDir)).toEqual([])
  })

  test('"latest" follows the app’s update channel pointer; the manifest alone is enough to review', async () => {
    const release = fakeRelease()
    const published = publishedRelease(release, 'v1.4.0')
    const feed = fakeFeed({
      ...published.objects,
      'channels/daily.json': published.releaseJson(),
    })
    const result = await withCortanaRelease(
      { release: { channel: 'pre-release' }, artifact: false },
      { fetch: feed.fetchImpl, tempDir: tempRoot(), platform: 'macos-arm64' },
      ({ tag, artifactPath }) => ({ tag, artifactPath })
    )
    expect(result).toEqual({ ok: true, value: { tag: 'v1.4.0', artifactPath: undefined } })
    expect(feed.requested).toEqual([
      'https://adea.dev/releases/cortana/channels/daily.json',
      'https://adea.dev/releases/cortana/v1.4.0/cortana-addon-v1.4.0-macos-arm64.addon.json',
    ])
  })

  test('an unsupported platform or a malformed tag fetches nothing', async () => {
    const feed = fakeFeed({})
    for (const [selector, platform, code] of [
      [{ tag: 'v1.2.3' }, null, 'platform_unsupported'],
      [{ tag: '../v1.2.3' }, 'macos-arm64', 'release_unavailable'],
    ] as const) {
      expect(
        await withCortanaRelease(
          { release: selector, artifact: true },
          { fetch: feed.fetchImpl, tempDir: tempRoot(), platform },
          () => true
        )
      ).toEqual({ ok: false, code })
    }
    expect(feed.requested).toEqual([])
  })
})

describe('the App Library commands', () => {
  function surface(
    dataDir: string,
    cortana: ReturnType<typeof createCortanaAddOnHost>,
    objects: Record<string, string | Buffer>,
    workspace: () => string | undefined = () => 'ws-1',
    account: () => string | undefined = () => ACCOUNT
  ) {
    const tempDir = tempRoot()
    const invoke = createCommandSurface(dataDir, {
      cortana,
      cortanaFeed: { fetch: fakeFeed(objects).fetchImpl, tempDir, platform: 'macos-arm64' },
      authorizedWorkspaceId: workspace,
      authorizedAccountId: account,
    })
    return { invoke, tempDir }
  }

  test('review, install, activate, deactivate and uninstall with a memory export', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key, {
      runExport: async () => '{"memories":[]}\n',
    })
    const { invoke, tempDir } = surface(dataDir, cortana, publishedRelease(release).objects)

    expect(await invoke('cortana_add_on_state')).toEqual({
      ok: true,
      value: {
        active: false,
        availability: 'not_installed',
        releaseKeyPublished: true,
        version: null,
      },
    })
    expect(await invoke('cortana_add_on_review', { tag: 'v1.2.3' })).toEqual({
      ok: true,
      value: { tag: 'v1.2.3', version: '0.0.0-test', requestedPermissions: ALL_PERMISSIONS },
    })
    expect(
      await invoke('cortana_add_on_install', {
        tag: 'v1.2.3',
        approvedPermissions: ALL_PERMISSIONS.slice(1),
      })
    ).toEqual({ ok: false, error: 'permissions_not_approved' })
    expect(cortana.availability()).toBe('not_installed')
    expect(
      await invoke('cortana_add_on_install', {
        tag: 'v1.2.3',
        approvedPermissions: ALL_PERMISSIONS,
      })
    ).toEqual({ ok: true, value: { version: '0.0.0-test' } })
    expect(cortana.availability()).toBe('installed')
    expect(readdirSync(tempDir)).toEqual([])

    // A window names only a project; the shell binds it to its own workspace and account.
    expect(await invoke('cortana_add_on_mapping')).toEqual({
      ok: true,
      value: { projectId: null, suggestedProjectId: 'default' },
    })
    for (const projectId of [7, '', 'my notes', '../escape', 'x'.repeat(201)])
      expect(await invoke('cortana_add_on_activate', { projectId })).toEqual({
        ok: false,
        error: 'lane_invalid',
      })
    expect(cortana.availability()).toBe('installed')
    expect(
      await invoke('cortana_add_on_activate', {
        projectId: 'work-notes',
        lanes: [{ ...LANE, workspaceId: 'ws-2' }],
        scopeDigest: `sha256:${'b'.repeat(64)}`,
      })
    ).toEqual({ ok: true, value: null })
    expect(cortana.mappedLanes()).toEqual([
      {
        workspaceId: 'ws-1',
        projectId: 'work-notes',
        scopeDigest: cortanaScopeDigest('ws-1', 'work-notes'),
        approvedBy: `adea-owner-${ACCOUNT}`,
      },
    ])
    expect(await invoke('cortana_add_on_mapping')).toEqual({
      ok: true,
      value: { projectId: 'work-notes', suggestedProjectId: 'default' },
    })
    expect((await invoke('cortana_add_on_state')).value).toMatchObject({
      active: true,
      availability: 'active',
    })
    expect(await invoke('cortana_add_on_deactivate')).toEqual({ ok: true, value: null })
    expect(cortana.availability()).toBe('disabled')
    // The mapping outlives deactivate, so the owner reactivates on the same project.
    expect((await invoke('cortana_add_on_mapping')).value).toMatchObject({
      projectId: 'work-notes',
    })

    expect(
      await invoke('cortana_add_on_uninstall', {
        offerMemoryExport: true,
        exportDestination: 'relative/folder',
      })
    ).toEqual({ ok: false, error: 'export_destination_invalid' })
    const folder = tempRoot()
    const removed = await invoke('cortana_add_on_uninstall', {
      offerMemoryExport: true,
      exportDestination: folder,
    })
    const [exported] = readdirSync(folder)
    expect(exported).toMatch(/^cortana-memory-\d{8}T\d{6}Z\.json$/)
    expect(removed).toEqual({
      ok: true,
      value: { exportedTo: join(folder, exported!), residue: [] },
    })
    expect(readFileSync(join(folder, exported!), 'utf8')).toBe('{"memories":[]}\n')
    expect(cortana.availability()).toBe('not_installed')
  })

  test('update installs exactly the reviewed newer tag in place and keeps the mapping', async () => {
    const signer = releaseSigner()
    const current = fakeRelease({ version: '1.0.0' }, 'cortana 1.0.0', signer)
    const next = fakeRelease({ version: '1.1.0' }, 'cortana 1.1.0', signer)
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, signer.key)
    const objects = {
      ...publishedRelease(current, 'v1.0.0').objects,
      ...publishedRelease(next, 'v1.1.0').objects,
    }
    const { invoke, tempDir } = surface(dataDir, cortana, objects)
    expect(
      await invoke('cortana_add_on_update', { tag: 'v1.1.0', approvedPermissions: ALL_PERMISSIONS })
    ).toEqual({
      ok: false,
      error: 'not_installed',
    })
    await invoke('cortana_add_on_install', { tag: 'v1.0.0', approvedPermissions: ALL_PERMISSIONS })
    await invoke('cortana_add_on_activate', { projectId: 'work-notes' })
    expect((await invoke('cortana_add_on_state')).value).toMatchObject({ version: '1.0.0' })
    // A different version through install is still refused: install never replaces a release.
    expect(
      await invoke('cortana_add_on_install', {
        tag: 'v1.1.0',
        approvedPermissions: ALL_PERMISSIONS,
      })
    ).toEqual({ ok: false, error: 'already_installed_different_version' })
    expect(await invoke('cortana_add_on_update', { tag: 'v1.1.0' })).toEqual({
      ok: false,
      error: 'permissions_not_approved',
    })
    expect(
      await invoke('cortana_add_on_update', { tag: 'v1.1.0', approvedPermissions: ALL_PERMISSIONS })
    ).toEqual({ ok: true, value: { version: '1.1.0' } })
    expect((await invoke('cortana_add_on_state')).value).toMatchObject({
      active: true,
      availability: 'active',
      version: '1.1.0',
    })
    expect((await invoke('cortana_add_on_mapping')).value).toMatchObject({
      projectId: 'work-notes',
    })
    expect(readdirSync(tempDir)).toEqual([])
    expect(
      await invoke('cortana_add_on_update', { tag: 'v1.0.0', approvedPermissions: ALL_PERMISSIONS })
    ).toEqual({ ok: false, error: 'update_not_newer' })
    await cortana.stop()
  })

  test('with no trusted release key, review and install fail closed as untrusted_key', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const cortana = createCortanaAddOnHost({
      dataDir,
      appVersion: '0.112.0',
      port: 47331,
      trustedKeys: [],
    })
    const { invoke, tempDir } = surface(dataDir, cortana, publishedRelease(release).objects)
    expect(await invoke('cortana_add_on_state')).toEqual({
      ok: true,
      value: {
        active: false,
        availability: 'not_installed',
        releaseKeyPublished: false,
        version: null,
      },
    })
    expect(await invoke('cortana_add_on_review', { tag: 'v1.2.3' })).toEqual({
      ok: false,
      error: 'untrusted_key',
    })
    expect(
      await invoke('cortana_add_on_install', {
        tag: 'v1.2.3',
        approvedPermissions: ALL_PERMISSIONS,
      })
    ).toEqual({ ok: false, error: 'untrusted_key' })
    expect(readdirSync(tempDir)).toEqual([])
    expect(existsSync(join(dataDir, 'addons'))).toBe(false)
  })

  test("activating one workspace keeps the machine's other mappings", async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    let workspace = 'ws-1'
    const { invoke } = surface(dataDir, cortana, publishedRelease(release).objects, () => workspace)
    await invoke('cortana_add_on_install', { tag: 'v1.2.3', approvedPermissions: ALL_PERMISSIONS })
    expect(await invoke('cortana_add_on_activate', { projectId: 'notes' })).toEqual({
      ok: true,
      value: null,
    })
    workspace = 'ws-2'
    expect(await invoke('cortana_add_on_activate', { projectId: 'work' })).toEqual({
      ok: true,
      value: null,
    })
    expect(cortana.mappedLanes().map((lane) => [lane.workspaceId, lane.projectId])).toEqual([
      ['ws-1', 'notes'],
      ['ws-2', 'work'],
    ])
    // Remapping a workspace replaces only its own lane.
    expect(await invoke('cortana_add_on_activate', { projectId: 'work-2' })).toEqual({
      ok: true,
      value: null,
    })
    expect(cortana.mappedLanes().map((lane) => [lane.workspaceId, lane.projectId])).toEqual([
      ['ws-1', 'notes'],
      ['ws-2', 'work-2'],
    ])
    expect(cortana.access('ws-1')?.projectId).toBe('notes')
    expect(cortana.access('ws-2')?.scopeDigest).toBe(cortanaScopeDigest('ws-2', 'work-2'))
    await cortana.deactivate()
  })

  test('with no local account at the machine, nothing is mapped', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    const { invoke } = surface(
      dataDir,
      cortana,
      publishedRelease(release).objects,
      () => 'ws-1',
      () => undefined
    )
    await invoke('cortana_add_on_install', { tag: 'v1.2.3', approvedPermissions: ALL_PERMISSIONS })
    expect(await invoke('cortana_add_on_activate', { projectId: 'notes' })).toEqual({
      ok: false,
      error: 'lane_invalid',
    })
    expect(cortana.availability()).toBe('installed')
  })

  test('a download refusal reaches the window by name; no workspace, no command', async () => {
    const release = fakeRelease()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, release.key)
    const published = publishedRelease(release)
    const { invoke } = surface(dataDir, cortana, {
      ...published.objects,
      'v1.2.3/release.json': published.releaseJson([published.assets[1]!]),
    })
    expect(
      await invoke('cortana_add_on_install', {
        tag: 'v1.2.3',
        approvedPermissions: ALL_PERMISSIONS,
      })
    ).toEqual({ ok: false, error: 'asset_missing' })

    const signedOut = surface(dataDir, cortana, published.objects, () => undefined).invoke
    for (const command of [
      'cortana_add_on_review',
      'cortana_add_on_install',
      'cortana_add_on_reinstall',
      'cortana_add_on_mapping',
      'cortana_add_on_activate',
      'cortana_add_on_deactivate',
      'cortana_add_on_uninstall',
    ])
      expect(await signedOut(command, { tag: 'v1.2.3' })).toEqual({
        ok: false,
        error: 'cortana_add_on_unavailable',
      })
  })
})

describe('the shell around the running add-on', () => {
  test('every lifecycle step tells the shell, so the Pi host picks up the lane without a restart', async () => {
    const release = fakeRelease()
    let changes = 0
    const { host: cortana } = host(tempRoot(), release.key, { onLaneChange: () => changes++ })
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect(changes).toBe(0)
    const activated = await cortana.activate({ lanes: [LANE] })
    expect(activated.ok).toBe(true)
    // The lane is readable by the time the shell is told.
    await Promise.resolve()
    expect(changes).toBe(1)
    expect(cortana.access('ws-1')?.mappingRef).toBe(MAPPING_1)
    await cortana.deactivate()
    await Promise.resolve()
    expect(changes).toBe(2)
    expect(cortana.access('ws-1')).toBeUndefined()
    // A refused step tells the shell too: the lane it reads is unchanged, so nothing restarts.
    const { host: refusing } = host(tempRoot(), release.key, { onLaneChange: () => changes++ })
    expect((await refusing.activate({ lanes: [LANE] })).ok).toBe(false)
    await Promise.resolve()
    expect(changes).toBe(3)
  })

  test('the exit path signals the Cortana process this shell launched, once', async () => {
    const release = fakeRelease()
    const children: Array<ReturnType<typeof Bun.spawn>> = []
    const { host: cortana } = host(tempRoot(), release.key, {
      // A real process stands in for Cortana: the exit path signals its pid.
      adapter: () => ({
        async spawn() {
          const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
          children.push(child)
          const identity = {
            pid: child.pid,
            pidStartIdentity: 'start',
            executableIdentity: 'sleep',
          }
          return { identity, processGroup: `pgid-${child.pid}` }
        },
        async currentIdentity(pid: number) {
          return { pid, pidStartIdentity: 'start', executableIdentity: 'sleep', processGroup: 'g' }
        },
        async probe() {
          return 'responsive' as const
        },
        async signalIdentity(identity: { pid: number }) {
          process.kill(identity.pid, 'SIGTERM')
        },
      }),
    })
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    expect(children).toHaveLength(1)
    cortana.terminateOnExit()
    cortana.terminateOnExit()
    expect(await children[0]!.exited).not.toBe(0)
    expect(children[0]!.signalCode).toBe('SIGTERM')
  })
})

describe('the installed release is verified at every start and never goes backwards', () => {
  /** Two releases under one key, an older and a newer one. */
  function releasePair() {
    const signer = releaseSigner()
    const older = fakeRelease({ version: '1.0.0' }, '#!/bin/sh\necho cortana 1.0.0\n', signer)
    const newer = fakeRelease({ version: '1.1.0' }, '#!/bin/sh\necho cortana 1.1.0\n', signer)
    return { key: signer.key, signer, older, newer }
  }

  test('a binary swapped while running is not restarted by the supervisor', async () => {
    const release = fakeRelease()
    const { host: cortana, adapter } = host(tempRoot(), release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    writeFileSync(cortana.paths.executable, 'tampered')
    adapter.live.clear()
    await cortana.observe()
    expect(adapter.launched).toHaveLength(1)
    await cortana.stop()
  })

  test('an install record whose version is not the signed one fails activation closed', async () => {
    const release = fakeRelease()
    const { host: cortana, adapter } = host(tempRoot(), release.key)
    cortana.install({ ...release, approvedPermissions: ALL_PERMISSIONS })
    const record = JSON.parse(readFileSync(cortana.paths.install, 'utf8'))
    writeFileSync(cortana.paths.install, JSON.stringify({ ...record, version: '9.9.9' }))
    expect(await cortana.activate({ lanes: [LANE] })).toEqual({
      ok: false,
      code: 'integrity_failure',
    })
    expect(adapter.launched).toHaveLength(0)
  })

  test('an older release, or the same version with other bytes, never installs again', async () => {
    const { key, signer, older, newer } = releasePair()
    const dataDir = tempRoot()
    const { host: cortana } = host(dataDir, key)
    expect(cortana.install({ ...newer, approvedPermissions: ALL_PERMISSIONS }).ok).toBe(true)
    expect(JSON.parse(readFileSync(cortana.paths.floor, 'utf8'))).toEqual({
      version: '1.1.0',
      manifest_digest: cortanaManifestDigest(newer.signedManifest.manifest),
    })
    expect((await cortana.uninstall()).ok).toBe(true)
    // The floor outlives the add-on root.
    expect(existsSync(cortana.paths.floor)).toBe(true)
    expect(cortana.install({ ...older, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'update_not_newer',
    })
    const rebuilt = fakeRelease({ version: '1.1.0' }, '#!/bin/sh\necho other bytes\n', signer)
    expect(cortana.install({ ...rebuilt, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'update_not_newer',
    })
    expect(cortana.availability()).toBe('not_installed')
    // The release the floor names installs again.
    expect(cortana.install({ ...newer, approvedPermissions: ALL_PERMISSIONS }).ok).toBe(true)
  })

  test('an older signed release put back under the add-on root does not start', async () => {
    const { key, older, newer } = releasePair()
    const dataDir = tempRoot()
    const { host: cortana, adapter } = host(dataDir, key)
    cortana.install({ ...newer, approvedPermissions: ALL_PERMISSIONS })
    // A complete, validly signed 1.0.0 install, made elsewhere and copied over this one.
    const { host: elsewhere } = host(tempRoot(), key)
    elsewhere.install({ ...older, approvedPermissions: ALL_PERMISSIONS })
    rmSync(cortana.paths.root, { recursive: true, force: true })
    cpSync(elsewhere.paths.root, cortana.paths.root, { recursive: true })
    expect(cortana.installedVersion()).toBe('1.0.0')
    expect(await cortana.activate({ lanes: [LANE] })).toEqual({
      ok: false,
      code: 'integrity_failure',
    })
    expect(adapter.launched).toHaveLength(0)
  })

  test('an install from before the floor sets it at activation; a committed update raises it', async () => {
    const { key, older, newer } = releasePair()
    const { host: cortana } = host(tempRoot(), key)
    cortana.install({ ...older, approvedPermissions: ALL_PERMISSIONS })
    rmSync(cortana.paths.floor)
    expect((await cortana.activate({ lanes: [LANE] })).ok).toBe(true)
    expect(JSON.parse(readFileSync(cortana.paths.floor, 'utf8')).version).toBe('1.0.0')
    expect((await cortana.update({ ...newer, approvedPermissions: ALL_PERMISSIONS })).ok).toBe(true)
    expect(JSON.parse(readFileSync(cortana.paths.floor, 'utf8')).version).toBe('1.1.0')
    await cortana.stop()
  })

  test('an unreadable floor refuses installs rather than dropping the protection', () => {
    const { key, older } = releasePair()
    const { host: cortana } = host(tempRoot(), key)
    mkdirSync(join(cortana.paths.floor, '..'), { recursive: true })
    writeFileSync(cortana.paths.floor, 'not json')
    expect(cortana.install({ ...older, approvedPermissions: ALL_PERMISSIONS })).toEqual({
      ok: false,
      code: 'update_not_newer',
    })
  })
})
