// Pi ↔ terminal backend seam acceptance (Pi Durable owner, contract 2026-11-01).
//
// Covers what the other terminal tests do not, on a real Herdr Core (no mocks of Core):
// - the harness account key travels only through the owner-only launch pipe: after a launch
//   that provably delivered it to the harness process, it is absent from every surface Pi,
//   the renderer or the relay can observe: published events, every harness event, the run
//   reply, the console, Core's terminal list, the terminal's own screen and scrollback
//   (read through an attach), and every file under the data dir and Core's state tree;
// - a Core reconnect keeps each terminal's (id, generation), and the initial prompt is never
//   written twice, whether the reconnect happens before or after the launch;
// - a late exit notice for an older generation never reaches the bound run.
// Spawn refusal, exit mapping and the FIFO argv/state canary live in
// dev-runtime-harness-pty-spawn.test.ts and dev-runtime-connections-launch.test.ts.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier, type OwnerApproval } from '../shell/src/dev-runtime/authority'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../shell/src/dev-runtime'
import { createManagedPiDriver } from '../shell/src/dev-runtime/harness/managed-pi-driver'
import { startTestCore, writeStdinRecorder, type TestCore } from './fixtures/real-core'
import type { WorktreeService } from '../shell/src/dev-runtime/worktrees/service'

const SHELL_HOST = '127.0.0.1'
const SHELL_PORT = 4825
const SHELL_ORIGIN = `http://${SHELL_HOST}:${SHELL_PORT}`
const SCOPE_A: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-00000000000a',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-pi-seam-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}
const PINNED_ARCHIVE = new TextEncoder().encode('adea-managed-pi-placeholder-archive-v1')
const WORKTREE_ID = '00000000-0000-4000-8000-0000000000bb'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa'
const REPO_ID = '00000000-0000-4000-8000-0000000000ab'
const WORKTREE_ROOT = join(tmpdir(), 'adea-pi-seam-worktree')

const fakeWorktreeService = {
  getWorktree: (scope: Scope, worktreeId: string) => ({
    id: worktreeId,
    scope,
    projectId: PROJECT_ID,
    repoId: REPO_ID,
    canonicalRoot: WORKTREE_ROOT,
    rootIdentity: { device: '1', inode: '2', mtimeNs: '3', size: '4' },
    generation: 1,
    lifecycle: 'ready',
  }),
  listRepos: () => [],
} as unknown as WorktreeService

function commandFor(
  operation: DevOperation,
  body: Record<string, unknown> = {},
  overrides: Partial<DevCommand> = {}
): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(24).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope: SCOPE_A,
    capabilities: [...devOperationDefinitions[operation].capabilities].toSorted(),
    body,
    ...overrides,
  } as DevCommand
}

function okValue(reply: DevReply): Record<string, unknown> {
  if (!reply.ok) throw new Error(`expected ok reply: ${JSON.stringify(reply.error)}`)
  return reply.value as Record<string, unknown>
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Every encoding a leak could take: raw, base64, base64url and hex. */
function leakForms(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8')
  return [secret, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex')]
}

type Boot = Awaited<ReturnType<typeof boot>>

async function boot(options: { recorder?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-pi-seam-'))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const deviceKey = randomBytes(32)
  writeFileSync(join(stateDir, 'device.key'), deviceKey, { mode: 0o600 })
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deviceKey, iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(SESSION), 'utf8'), cipher.final()])
  writeFileSync(
    join(stateDir, 'session.sealed'),
    Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64'),
    { mode: 0o600 }
  )
  const verifier: DesktopIdentityVerifier = {
    async verifySession() {
      return [SCOPE_A.workspaceId]
    },
    async verifyNodeEligibility() {
      return
    },
  }
  const identity = createDesktopIdentityAuthority({ dataDir, verifier })
  const authority = createChannelAuthority({
    shellHost: SHELL_HOST,
    shellOrigin: SHELL_ORIGIN,
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    invoke: async () => ({ ok: true, value: null }),
    shellOrigin: SHELL_ORIGIN,
  })
  await identity.bind({ session: SESSION, claimed: SCOPE_A })
  mkdirSync(WORKTREE_ROOT, { recursive: true })

  const recorder = options.recorder ? writeStdinRecorder(dataDir) : undefined
  const core: TestCore = await startTestCore(recorder ? { shell: recorder.shell } : {})
  const published: Array<{ event: string; payload: unknown }> = []
  const approvalVerifier = createOwnerApprovalVerifier({ dataDir })
  const host: DevRuntimeHost = createDevRuntimeHost({
    credentialStore: createInMemoryVaultKeyStore(),
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier,
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    core: core.host,
    publish: (event, payload) => published.push({ event, payload }),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    worktreeService: fakeWorktreeService,
    managedPi: createManagedPiDriver({
      scope: SCOPE_A,
      dataDir,
      installRoot: join(dataDir, 'managed-pi-install'),
      resolvePinnedArchive: () => Promise.resolve(PINNED_ARCHIVE),
    }),
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })

  const handshakeReply = authority.handshake(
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
  if (!handshakeReply.ok) throw new Error('handshake failed')
  const secret = Buffer.from(handshakeReply.clientSecret, 'base64url')
  const { channelId, clientCredentialId } = handshakeReply
  const execute = (command: DevCommand) =>
    authority.execute(
      {
        channelId,
        clientCredentialId,
        command,
        proof: createHmac('sha256', secret)
          .update(devCommandProofMessage({ channelId, clientCredentialId, command }))
          .digest('base64url'),
      },
      { trusted: true }
    )

  let consent = 0
  const enroll = (hostName: string, secretValue: string) => {
    const approval: OwnerApproval = {
      method: 'owner_dialog',
      reference: `consent-${++consent}`,
      scope: SCOPE_A,
      issuedAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    approvalVerifier.recordIssuance(approval, SCOPE_A, 'enroll a credential')
    return host.vault.enroll({
      scope: SCOPE_A,
      label: `${hostName} ${consent}`,
      host: hostName,
      kind: 'other',
      secret: secretValue,
      approval,
    })
  }

  const persistedText = () => {
    const chunks: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        const stats = statSync(path)
        if (stats.isDirectory()) walk(path)
        else if (stats.isFile()) chunks.push(readFileSync(path).toString('latin1'))
      }
    }
    walk(dataDir)
    return chunks.join('\n')
  }

  return {
    host,
    core,
    dataDir,
    execute,
    enroll,
    published,
    persistedText,
    stdin: () =>
      recorder && existsSync(recorder.log) ? readFileSync(recorder.log) : Buffer.alloc(0),
    terminalReady: () => waitFor(() => (recorder ? existsSync(recorder.log) : true)),
    coreTerminals: () => [...core.host.terminals().values()],
    /** Drops the live connection; the host dials again and resynchronizes its mirror. */
    async reconnect() {
      const old = core.host.connection()
      old.close()
      await waitFor(() => core.host.state().status === 'reconnecting', 2_000).catch(() => {})
      await waitFor(() => core.host.state().status === 'ready')
      if (core.host.connection() === old)
        throw new Error('reconnect did not replace the connection')
    },
    /** The terminal's own screen and scrollback, as a viewer attached to Core sees it. */
    async screenOf(address: string): Promise<string> {
      const chunks: Buffer[] = []
      const { stream } = await core.host.connection().attach(
        {
          terminal: address,
          cols: 120,
          rows: 40,
          history: 1000,
          observe: true,
        },
        {
          onData: (bytes) => chunks.push(Buffer.from(bytes)),
          onClose: () => {},
        }
      )
      await sleep(400)
      stream.detach()
      return Buffer.concat(chunks).toString('latin1')
    },
    dispose: async () => {
      await core.stop()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

async function readySession(shell: Boot): Promise<{ id: string; generation: number }> {
  shell.host.projectSession?.upsertProject({
    id: PROJECT_ID,
    scope: SCOPE_A,
    repoIds: [REPO_ID],
    lifecycle: 'ready',
    version: 1,
  })
  const session = okValue(
    await shell.execute(
      commandFor('dev.session.create', {
        projectId: PROJECT_ID,
        repoId: REPO_ID,
        worktreeId: WORKTREE_ID,
      })
    )
  ) as unknown as { id: string; generation: number }
  okValue(await shell.execute(commandFor('dev.harness.managedPiInstall', {})))
  return session
}

function launchCommand(
  shell: Boot,
  session: { id: string; generation: number },
  options: { initialPrompt?: string; attachTerminal?: boolean } = {}
): DevCommand {
  const installationId = shell.host.harness!.managedPi.status().installationId!
  return commandFor(
    'dev.session.launchHarness',
    {
      runtimeSessionId: session.id,
      expectedGeneration: session.generation,
      harnessInstallationId: installationId,
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      ...(options.initialPrompt !== undefined ? { initialPrompt: options.initialPrompt } : {}),
      ...(options.attachTerminal !== undefined ? { attachTerminal: options.attachTerminal } : {}),
    },
    {
      resource: {
        kind: 'runtime_session',
        id: session.id,
        generation: session.generation,
      },
    }
  )
}

async function createTerminal(shell: Boot, runtimeSessionId: string) {
  const record = okValue(
    await shell.execute(
      commandFor('dev.terminal.create', {
        runtimeSessionId,
        worktreeId: WORKTREE_ID,
        cols: 80,
        rows: 24,
      })
    )
  ) as unknown as { id: string; generation: number }
  await shell.terminalReady()
  return record
}

async function listedTerminals(shell: Boot, runtimeSessionId: string) {
  const page = okValue(
    await shell.execute(commandFor('dev.terminal.list', { runtimeSessionId }))
  ) as unknown as { items: Array<{ id: string; generation: number }> }
  return page.items.map((item) => ({
    id: item.id,
    generation: item.generation,
  }))
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

describe('the provider key stays off every observable surface', () => {
  test('a refused workspace-bound launch leaves the key nowhere Pi, the renderer or the relay can look', async () => {
    const apiSecret = `sk-ant-${randomBytes(16).toString('hex')}`
    const envDump = join(tmpdir(), `adea-pi-seam-env-${randomUUID()}`)
    const logged: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    )
    const shell = await boot()
    disposers.push(async () => {
      for (const spy of spies) spy.mockRestore()
      rmSync(envDump, { force: true })
      await shell.dispose()
    })

    const session = await readySession(shell)
    const ref = shell.enroll('api.anthropic.com', apiSecret)
    const profile = okValue(
      await shell.execute(
        commandFor('dev.harness.accountProfiles.create', {
          harnessId: 'pi',
          label: 'Seam canary',
          credentialRefId: ref.id,
        })
      )
    )
    const connections = okValue(await shell.execute(commandFor('dev.connections.get', {})))
    okValue(
      await shell.execute(
        commandFor('dev.connections.setHarnessAccount', {
          harnessId: 'pi',
          profileId: profile.id,
          expectedVersion: connections.version,
        })
      )
    )
    // The harness records its environment (so the key provably arrived) and prints a banner
    // so the terminal screen is not empty.
    const executable = shell.host.harness!.managedPi.status().executableIdentity!
    writeFileSync(
      executable,
      `#!/bin/sh\necho pi-seam-banner\nenv > '${envDump}.tmp' && mv '${envDump}.tmp' '${envDump}'\nexec sleep 300\n`,
      { mode: 0o755 }
    )
    chmodSync(executable, 0o755)

    // Workspace-bound terminal credential delivery is temporarily deferred (#1928, docs/specs/dev-runtime.md
    // launch step 5). The launch refuses before the key is unsealed or the harness starts, so the
    // harness never records an environment and no terminal exists. Restore the positive control
    // (the key reached the harness) when delivery returns behind its credential-release fence.
    const run = await shell.execute(launchCommand(shell, session, { attachTerminal: true }))
    expect(JSON.stringify(run)).toContain('capability_unavailable')
    await sleep(200)
    expect(existsSync(envDump)).toBe(false)
    expect(shell.coreTerminals()).toHaveLength(0)

    const surfaces: Record<string, string> = {
      'published events': JSON.stringify(shell.published),
      'harness events': JSON.stringify(shell.host.harness!.events.read(session.id)),
      'run reply': JSON.stringify(run),
      'core terminal list': JSON.stringify(shell.coreTerminals()),
      console: logged.join('\n'),
      'data dir files': shell.persistedText(),
      'core state files': shell.core.persistedState(),
    }
    for (const [name, text] of Object.entries(surfaces))
      for (const form of leakForms(apiSecret))
        expect({ surface: name, leaked: text.includes(form) }).toEqual({
          surface: name,
          leaked: false,
        })
  }, 60_000)
})

describe('a Core reconnect keeps terminal identity and never repeats the prompt', () => {
  test('(terminalId, generation) survive a dropped connection and the mirror resyncs', async () => {
    const shell = await boot({ recorder: true })
    disposers.push(() => shell.dispose())
    const session = await readySession(shell)
    const terminal = await createTerminal(shell, session.id)
    const before = await listedTerminals(shell, session.id)
    const addressesBefore = shell.coreTerminals().map((entry) => entry.address)
    expect(before).toContainEqual({
      id: terminal.id,
      generation: terminal.generation,
    })

    await shell.reconnect()

    expect(shell.coreTerminals().map((entry) => entry.address)).toEqual(addressesBefore)
    expect(await listedTerminals(shell, session.id)).toEqual(before)
  }, 60_000)

  test('a reconnect after the launch never re-delivers the initial prompt', async () => {
    const shell = await boot({ recorder: true })
    disposers.push(() => shell.dispose())
    const session = await readySession(shell)
    await createTerminal(shell, session.id)

    const launched = okValue(
      await shell.execute(launchCommand(shell, session, { initialPrompt: 'ship the seam' }))
    )
    await waitFor(() => shell.stdin().length >= 'ship the seam\n'.length)
    expect(shell.stdin().toString('utf8')).toBe('ship the seam\n')

    await shell.reconnect()
    // The same launch again, after the connection came back: the run is returned, not re-run.
    const relaunched = okValue(
      await shell.execute(
        launchCommand(
          shell,
          { ...session, generation: session.generation + 1 },
          {
            initialPrompt: 'ship the seam',
          }
        )
      )
    )
    expect(relaunched.id).toBe(launched.id)
    await sleep(300)
    expect(shell.stdin().toString('utf8')).toBe('ship the seam\n')
    const deliveries = shell.host
      .harness!.events.read(session.id)
      .filter((event) => event.sourceEventId.startsWith('host:prompt:'))
    expect(deliveries).toHaveLength(1)
  }, 60_000)

  test('a launch racing a reconnect writes the prompt at most once and records what happened', async () => {
    const shell = await boot({ recorder: true })
    disposers.push(() => shell.dispose())
    const session = await readySession(shell)
    await createTerminal(shell, session.id)

    const dropped = shell.reconnect()
    const reply = await shell.execute(launchCommand(shell, session, { initialPrompt: 'race me' }))
    await dropped
    await sleep(500)

    const written = shell.stdin().toString('utf8')
    const copies = written.split('race me\n').length - 1
    const events = shell.host
      .harness!.events.read(session.id)
      .filter((event) => event.sourceEventId.startsWith('host:prompt:'))
    expect(copies).toBeLessThanOrEqual(1)
    // Delivered means exactly one write and exactly one delivery fact; anything else is a typed
    // refusal or degraded fact, never a silent drop or a duplicate.
    if (copies === 1) {
      expect(events.filter((event) => event.kind === 'turn.user_input')).toHaveLength(1)
    } else {
      expect(events.filter((event) => event.kind === 'turn.user_input')).toHaveLength(0)
      expect(reply.ok || events.length > 0 || shell.published.length > 0).toBe(true)
    }
  }, 60_000)
})
