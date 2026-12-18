import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  DevCommand,
  DevOperation,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import type { HarnessAccountResolution } from '../shell/src/dev-runtime/connections/register'
import type { ResolvedHarnessInstallation } from '../shell/src/dev-runtime/harness/acp-lane'
import {
  registerHarnessRuntime,
  type HarnessRuntimeInput,
} from '../shell/src/dev-runtime/harness/register'
import { VaultSecret } from '../shell/src/dev-runtime/vault'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createSessionRootCheck } from '../shell/src/dev-runtime/project-roots'
import {
  createRootBookmarkAuthority,
  type RootBookmarkRecord,
} from '../shell/src/dev-runtime/roots'

// Exercise the real registered handlers after channel admission, with only the
// process seams replaced. No cloud account, native login, or actual key is used.
function fixture(
  options: {
    auth?: ResolvedHarnessInstallation['auth']
    health?: ResolvedHarnessInstallation['health']
    family?: 'claude-code' | 'opencode'
    account?: HarnessRuntimeInput['resolveHarnessAccount']
    beforeSpawn?: () => Promise<void>
    beforeTerminal?: () => Promise<void>
    assertSessionRoot?: HarnessRuntimeInput['assertSessionRoot']
  } = {}
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-admission-'))
  const scope: Scope = {
    accountId: randomUUID(),
    workspaceId: randomUUID(),
    runtimeNodeId: randomUUID(),
  }
  let session: RuntimeSession = {
    id: randomUUID(),
    scope,
    projectId: randomUUID(),
    repoId: randomUUID(),
    worktreeId: randomUUID(),
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  const installationId = randomUUID()
  const terminalId = randomUUID()
  const family = options.family ?? 'claude-code'
  const inventoryDir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(inventoryDir, { recursive: true })
  writeFileSync(
    join(inventoryDir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [
        {
          kind: 'connection',
          entry: {
            id: installationId,
            scope,
            family,
            displayName: family,
            driverId: 'fixture',
            driverVersion: '1',
            provenance: 'user_managed',
            executableIdentity: '/fixture/harness',
            executableLabel: family,
            protocol: 'acp',
            acpAvailability: 'available',
            acpVersion: '1',
            version: '1',
            auth: options.auth ?? 'ready',
            health: options.health ?? 'healthy',
            compatibility: 'compatible',
            capabilities: ['acp'],
            sessionOperations: ['session.new'],
            entitlementHints: [],
            limitations: [],
            transport: 'direct_local',
            models: [],
            observedAt: new Date().toISOString(),
            generation: 1,
          },
        },
      ],
    })
  )
  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  const state = {
    structuredSpawns: 0,
    terminalSpawns: 0,
    prompts: 0,
    terminalPrompts: 0,
    /** The argv of the last terminal spawn, after the executable. */
    terminalArgs: [] as readonly string[],
    connections: [] as string[],
    closedConnections: [] as string[],
    secret: undefined as VaultSecret | undefined,
    sessionWrites: 0,
  }
  const runtime = registerHarnessRuntime({
    authority: {
      ...createChannelAuthority({ shellHost: '127.0.0.1', shellOrigin: 'http://127.0.0.1:4789' }),
      registerCommandProvider: (operation, handler) => {
        providers.set(operation, handler)
      },
    },
    scope,
    dataDir,
    resolveSession: (id) => (id === session.id ? session : undefined),
    persistSession: (next) => {
      state.sessionWrites += 1
      session = next
    },
    resolveWorktreeRoot: () => dataDir,
    ...(options.assertSessionRoot ? { assertSessionRoot: options.assertSessionRoot } : {}),
    ...(options.account ? { resolveHarnessAccount: options.account } : {}),
    acpDriver: {
      driverId: 'fixture',
      driverVersion: '1',
      async spawn(request) {
        state.structuredSpawns += 1
        state.connections.push(request.connectionId)
        await options.beforeSpawn?.()
        return {
          ok: true,
          handshake: {
            protocolVersion: '1',
            capabilities: ['session'],
            sessionOperations: ['session.new', 'session.prompt'],
            history: 'unavailable',
            processIdentity: 'fixture:1',
          },
        }
      },
      async close(request) {
        state.closedConnections.push(request.connectionId)
      },
      async deliverPrompt(input) {
        state.prompts += 1
        return {
          ok: true,
          bytes: new TextEncoder().encode(input.prompt).byteLength,
          processIdentity: 'fixture:1',
        }
      },
    },
    spawnHarnessTerminal: async (input) => {
      state.terminalSpawns += 1
      state.terminalArgs = input.args ?? []
      state.secret = input.launchCredential?.secret
      await options.beforeTerminal?.()
      return { ok: true, terminalId, terminalGeneration: 1 }
    },
    deliverPrompt: async (request) => {
      state.terminalPrompts += 1
      return {
        ok: true,
        terminalId,
        terminalGeneration: 1,
        chunks: 1,
        bytes: new TextEncoder().encode(request.prompt).byteLength,
      }
    },
  })
  const execute = (operation: DevOperation, extra: Record<string, unknown> = {}) => {
    const launch = operation !== 'dev.harness.acpConnect'
    return Promise.resolve().then(() =>
      providers.get(operation)!({
        schemaVersion: 1,
        operation,
        requestId: randomUUID(),
        nonce: 'fixture',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        scope,
        capabilities: [],
        resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
        body: {
          runtimeSessionId: session.id,
          expectedGeneration: session.generation,
          ...(operation !== 'dev.session.launchDefault'
            ? { harnessInstallationId: installationId }
            : {}),
          ...(launch ? { agentProfileId: 'fixture-profile', agentProfileVersion: 1 } : {}),
          ...extra,
        },
      } as DevCommand)
    )
  }
  runtime.preferences.upsert({
    scope,
    harnessInstallationId: installationId,
    enabled: true,
    default: true,
    version: 1,
    sortKey: '0',
  })
  return {
    runtime,
    scope,
    state,
    execute,
    archive: () => {
      session = { ...session, archived: true }
    },
    advanceGeneration: () => {
      session = { ...session, generation: session.generation + 1 }
    },
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  }
}

const operations = [
  'dev.session.launchHarness',
  'dev.session.launchDefault',
  'dev.harness.acpConnect',
] as const

describe('harness pre-spawn admission', () => {
  for (const operation of operations) {
    test(`${operation} refuses a session whose folder access was revoked or replaced`, async () => {
      const rootsDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-harness-root-')))
      const folder = join(rootsDir, 'checkout')
      mkdirSync(folder)
      const roots = createRootBookmarkAuthority({
        dataDir: rootsDir,
        approvalVerifier: createOwnerApprovalVerifier({ dataDir: rootsDir }),
      })
      let bookmark: RootBookmarkRecord | undefined
      let checkScope: Scope | undefined
      const repoId = randomUUID()
      const check = (worktreeId: string) =>
        createSessionRootCheck({
          roots,
          scope: checkScope!,
          findWorktree: () => ({ repoId }),
          listRepos: () => [
            {
              id: repoId,
              scope: checkScope!,
              kind: 'folder',
              lifecycle: 'ready',
              canonicalRoot: folder,
              rootIdentity: { mtimeNs: '0', size: '0' },
              rootBookmarkId: bookmark!.id,
              projectIds: [],
              version: 1,
              updatedAt: new Date().toISOString(),
            },
          ],
        })(worktreeId)
      const f = fixture({ assertSessionRoot: check })
      checkScope = f.scope
      bookmark = roots.authorize({ scope: f.scope, absolutePath: folder })
      const extra = operation === 'dev.harness.acpConnect' ? {} : { initialPrompt: 'hello' }
      try {
        // A valid root still launches.
        await f.execute(operation, extra)
        expect(f.state.structuredSpawns).toBe(1)
        const g = fixture({ assertSessionRoot: check })
        try {
          checkScope = g.scope
          bookmark = roots.authorize({ scope: g.scope, absolutePath: folder })
          renameSync(folder, `${folder}-old`)
          mkdirSync(folder)
          await expect(g.execute(operation, extra)).rejects.toMatchObject({
            code: 'unauthorized_root',
            message: `Project folder was replaced: ${folder}`,
          })
          expect(g.state.structuredSpawns).toBe(0)
          expect(g.state.terminalSpawns).toBe(0)
          expect(g.runtime.lane.list()).toEqual([])
        } finally {
          g.cleanup()
        }
        const h = fixture({ assertSessionRoot: check })
        try {
          checkScope = h.scope
          bookmark = roots.authorize({ scope: h.scope, absolutePath: folder })
          roots.revoke({
            scope: h.scope,
            bookmarkId: bookmark.id,
            expectedVersion: bookmark.version,
          })
          await expect(h.execute(operation, extra)).rejects.toMatchObject({
            code: 'unauthorized_root',
            message: `Folder access was removed: ${folder}`,
          })
          expect(h.state.structuredSpawns).toBe(0)
          expect(h.state.terminalSpawns).toBe(0)
          expect(h.runtime.lane.list()).toEqual([])
        } finally {
          h.cleanup()
        }
      } finally {
        f.cleanup()
        rmSync(rootsDir, { recursive: true, force: true })
      }
    })
    test(`${operation} rejects a revoked account before any child starts`, async () => {
      const f = fixture({
        account: () => {
          throw { code: 'auth_required', message: 'fixture revoked account' }
        },
      })
      try {
        await expect(f.execute(operation)).rejects.toMatchObject({ code: 'auth_required' })
        expect(f.state.structuredSpawns).toBe(0)
        expect(f.state.terminalSpawns).toBe(0)
        expect(f.runtime.lane.list()).toEqual([])
        expect(f.runtime.history.list()).toEqual([])
      } finally {
        f.cleanup()
      }
    })
    for (const eligibility of [
      { auth: 'expired' as const, code: 'auth_required' },
      { health: 'unhealthy' as const, code: 'unavailable' },
    ]) {
      test(`${operation} rejects ${eligibility.code} before spawning`, async () => {
        const f = fixture(eligibility)
        try {
          await expect(f.execute(operation)).rejects.toMatchObject({ code: eligibility.code })
          expect(f.state.structuredSpawns).toBe(0)
          expect(f.runtime.lane.list()).toEqual([])
          expect(f.runtime.history.list()).toEqual([])
        } finally {
          f.cleanup()
        }
      })
    }
    test(`${operation} never substitutes ambient auth for a workspace binding`, async () => {
      let reads = 0
      const account: HarnessAccountResolution = {
        connection: 'workspace',
        harnessId: 'claude-code',
        profileId: randomUUID(),
        profileVersion: 1,
        envKey: 'ANTHROPIC_API_KEY',
        readSecret: () => {
          reads += 1
          return new VaultSecret('fixture-only')
        },
      }
      const f = fixture({ account: () => account })
      try {
        await expect(f.execute(operation)).rejects.toMatchObject({ code: 'capability_unavailable' })
        expect(reads).toBe(0)
        expect(f.state.structuredSpawns).toBe(0)
        expect(f.runtime.lane.list()).toEqual([])
        expect(f.runtime.history.list()).toEqual([])
      } finally {
        f.cleanup()
      }
    })
    test(`${operation} preserves an explicit device-default ACP path`, async () => {
      const f = fixture({
        account: () => ({ connection: 'device_default', harnessId: 'claude-code' }),
      })
      try {
        await f.execute(
          operation,
          operation === 'dev.harness.acpConnect' ? {} : { initialPrompt: 'local prompt' }
        )
        expect(f.state.structuredSpawns).toBe(1)
        expect(f.state.terminalSpawns).toBe(0)
        expect(f.state.prompts).toBe(operation === 'dev.harness.acpConnect' ? 0 : 1)
        expect(f.state.secret).toBeUndefined()
      } finally {
        f.cleanup()
      }
    })
    for (const family of ['claude-code', 'opencode'] as const) {
      test(`${operation} preserves unbound local ${family} without an Adea account resolver`, async () => {
        const f = fixture({ family })
        try {
          await f.execute(
            operation,
            operation === 'dev.harness.acpConnect' ? {} : { initialPrompt: 'hello' }
          )
          expect(f.state.structuredSpawns).toBe(1)
          expect(f.state.terminalSpawns).toBe(0)
          expect(f.state.prompts).toBe(operation === 'dev.harness.acpConnect' ? 0 : 1)
        } finally {
          f.cleanup()
        }
      })
    }
  }
  for (const operation of ['dev.session.launchHarness', 'dev.session.launchDefault'] as const) {
    for (const binding of ['active', 'replaced', 'revoked'] as const) {
      test(`${operation} defers ${binding} workspace PTY admission before any side effect`, async () => {
        let reads = 0
        const f = fixture({
          auth: 'required',
          account: () => {
            if (binding === 'revoked')
              throw { code: 'auth_required', message: 'fixture revoked account' }
            return {
              connection: 'workspace',
              harnessId: 'claude-code',
              profileId: binding === 'replaced' ? 'replacement-profile' : 'active-profile',
              profileVersion: 1,
              envKey: 'ANTHROPIC_API_KEY',
              readSecret: () => {
                reads += 1
                return new VaultSecret('fixture-only')
              },
            }
          },
        })
        try {
          await expect(
            f.execute(operation, { attachTerminal: true, initialPrompt: 'private prompt' })
          ).rejects.toMatchObject({
            code: binding === 'revoked' ? 'auth_required' : 'capability_unavailable',
          })
          expect(reads).toBe(0)
          expect(f.state.terminalSpawns).toBe(0)
          expect(f.state.structuredSpawns).toBe(0)
          expect(f.state.sessionWrites).toBe(0)
          expect(f.state.prompts).toBe(0)
          expect(f.state.terminalPrompts).toBe(0)
          expect(f.runtime.lane.list()).toEqual([])
          expect(f.runtime.history.list()).toEqual([])
        } finally {
          f.cleanup()
        }
      })
    }
    for (const account of ['unbound', 'device_default'] as const) {
      test(`${operation} preserves ${account} PTY launch`, async () => {
        const f = fixture(
          account === 'unbound'
            ? {}
            : {
                account: () => ({ connection: 'device_default', harnessId: 'claude-code' }),
              }
        )
        try {
          await f.execute(operation, { attachTerminal: true, initialPrompt: 'local prompt' })
          expect(f.state.terminalSpawns).toBe(1)
          expect(f.state.structuredSpawns).toBe(0)
          // Claude Code takes its first prompt on its command line, never typed (adea#399).
          expect(f.state.terminalArgs.at(-1)).toBe('local prompt')
          expect(f.state.terminalPrompts).toBe(0)
          expect(f.state.secret).toBeUndefined()
        } finally {
          f.cleanup()
        }
      })
    }
  }
  test('a workspace-bound terminal launch cannot deliver through an older ambient structured lane', async () => {
    let bound = false
    let reads = 0
    const f = fixture({
      account: () =>
        bound
          ? {
              connection: 'workspace',
              harnessId: 'claude-code',
              profileId: randomUUID(),
              profileVersion: 1,
              envKey: 'ANTHROPIC_API_KEY',
              readSecret: () => {
                reads += 1
                return new VaultSecret('fixture-only')
              },
            }
          : { connection: 'device_default', harnessId: 'claude-code' },
    })
    try {
      await f.execute('dev.harness.acpConnect')
      bound = true
      await expect(
        f.execute('dev.session.launchHarness', {
          attachTerminal: true,
          initialPrompt: 'private prompt',
        })
      ).rejects.toMatchObject({ code: 'capability_unavailable' })
      expect(f.state.structuredSpawns).toBe(1)
      expect(f.state.terminalSpawns).toBe(0)
      expect(f.state.prompts).toBe(0)
      expect(reads).toBe(0)
      expect(f.runtime.history.list()).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('harness admission after an awaited spawn', () => {
  for (const operation of operations) {
    for (const change of ['revoked', 'bound', 'archived', 'generation'] as const) {
      test(`${operation} rechecks ${change} after the handshake and closes only its connection`, async () => {
        const entered = deferred()
        const release = deferred()
        let changed = false
        let reads = 0
        const profileId = randomUUID()
        const f = fixture({
          account: () => {
            if (changed && change === 'revoked') throw { code: 'auth_required' }
            if (changed && change === 'bound')
              return {
                connection: 'workspace',
                harnessId: 'claude-code',
                profileId,
                profileVersion: 1,
                envKey: 'ANTHROPIC_API_KEY',
                readSecret: () => {
                  reads += 1
                  return new VaultSecret('fixture-only')
                },
              }
            return { connection: 'device_default', harnessId: 'claude-code' }
          },
          beforeSpawn: async () => {
            entered.resolve()
            await release.promise
          },
        })
        const launching = f.execute(
          operation,
          operation === 'dev.harness.acpConnect' ? {} : { initialPrompt: 'private prompt' }
        )
        try {
          await entered.promise
          changed = true
          if (change === 'archived') f.archive()
          if (change === 'generation') f.advanceGeneration()
          release.resolve()
          await expect(launching).rejects.toMatchObject({
            code:
              change === 'revoked'
                ? 'auth_required'
                : change === 'bound'
                  ? 'capability_unavailable'
                  : change === 'archived'
                    ? 'invalid_state'
                    : 'stale_generation',
          })
          expect(f.state.prompts).toBe(0)
          expect(f.state.terminalPrompts).toBe(0)
          expect(reads).toBe(0)
          expect(f.state.closedConnections).toEqual(f.state.connections)
          expect(f.runtime.lane.list({ state: 'ready' })).toEqual([])
          expect(f.runtime.history.list()).toEqual([])
        } finally {
          release.resolve()
          await launching.catch(() => undefined)
          f.cleanup()
        }
      })
    }
  }

  test('a pending ambient ACP connection cannot steal a workspace-bound PTY prompt', async () => {
    const entered = deferred()
    const release = deferred()
    const profileId = randomUUID()
    let bound = false
    let connect!: Promise<unknown>
    const f = fixture({
      account: () =>
        bound
          ? {
              connection: 'workspace',
              harnessId: 'claude-code',
              profileId,
              profileVersion: 1,
              envKey: 'ANTHROPIC_API_KEY',
              readSecret: () => new VaultSecret('fixture-only'),
            }
          : { connection: 'device_default', harnessId: 'claude-code' },
      beforeSpawn: async () => {
        entered.resolve()
        await release.promise
      },
      beforeTerminal: async () => {
        release.resolve()
        await connect.catch(() => undefined)
      },
    })
    try {
      connect = f.execute('dev.harness.acpConnect')
      await entered.promise
      bound = true
      await expect(
        f.execute('dev.session.launchHarness', {
          attachTerminal: true,
          initialPrompt: 'private bound prompt',
        })
      ).rejects.toMatchObject({ code: 'capability_unavailable' })
      release.resolve()
      await expect(connect).rejects.toMatchObject({ code: 'capability_unavailable' })
      expect(f.state.prompts).toBe(0)
      expect(f.state.terminalPrompts).toBe(0)
      expect(f.state.closedConnections).toEqual(f.state.connections)
      expect(f.runtime.lane.list({ state: 'ready' })).toEqual([])
    } finally {
      release.resolve()
      await connect?.catch(() => undefined)
      f.cleanup()
    }
  })

  test('explicit terminal intent pins delivery to that terminal, never an existing ACP lane', async () => {
    const f = fixture()
    try {
      await f.execute('dev.harness.acpConnect')
      await f.execute('dev.session.launchHarness', {
        attachTerminal: true,
        initialPrompt: 'terminal prompt',
      })
      expect(f.state.prompts).toBe(0)
      // The terminal's harness gets it on its command line (adea#399).
      expect(f.state.terminalArgs.at(-1)).toBe('terminal prompt')
      expect(f.state.terminalPrompts).toBe(0)
    } finally {
      f.cleanup()
    }
  })
})
