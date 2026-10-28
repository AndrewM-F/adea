import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  decodeRuntimeSession,
  devCommandProofMessage,
  devOperationDecoders,
  type DevCommand,
} from '../../../packages/types/src/dev-runtime'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const selector = {
  intentId: '00000000-0000-4000-8000-000000000004',
  delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
}
const evidence = () => ({
  workspaceId: scope.workspaceId,
  remote: {
    ...selector,
    childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    ownerInstanceId: '00000000-0000-4000-8000-000000000005',
  },
})

test('legacy local codec stays strict and remote sessions cannot carry local authority', () => {
  const local = {
    id: 'local',
    scope,
    projectId: 'project',
    repoId: 'repo',
    worktreeId: 'worktree',
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  expect(decodeRuntimeSession(local)).toEqual(local)
  const remote = {
    kind: 'control_plane_remote',
    id: 'remote',
    scope,
    lifecycle: 'active',
    archived: false,
    projection: 'remote_read_only',
    generation: 1,
    version: 1,
    remote: evidence().remote,
  }
  expect(decodeRuntimeSession(remote)).toEqual(remote)
  for (const extra of [
    { worktreeId: 'fabricated' },
    { activeHarnessRunId: 'fabricated' },
    { permission: 'control' },
  ])
    expect(() => decodeRuntimeSession({ ...remote, ...extra })).toThrow()
  expect(() => decodeRuntimeSession({ ...local, unknown: true })).toThrow()
})

test('remote attach persists one read-only session, revalidates, and reopens without a local session', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-remote-session-'))
  let current = evidence()
  let reads = 0
  const options = {
    authority: { registerCommandProvider() {} },
    dataDir,
    scope,
    readRemoteChild: async () => {
      reads++
      return structuredClone(current)
    },
    assertRemoteScopeCurrent() {},
  }
  try {
    let runtime = registerProjectSessionRuntime(options)
    const [first, replay] = await Promise.all([
      runtime.attachRemoteSession(selector),
      runtime.attachRemoteSession(selector),
    ])
    expect(replay).toEqual(first)
    expect(reads).toBe(4)
    expect(first.kind).toBe('control_plane_remote')
    expect(first).not.toHaveProperty('worktreeId')
    expect(first).not.toHaveProperty('activeHarnessRunId')
    expect(runtime.getSession(first.id)).toBeUndefined()
    const list = runtime.providers['dev.session.list']!
    const listed = list({ scope, body: {} } as never) as { items: unknown[] }
    expect(listed.items).toEqual([])
    runtime = registerProjectSessionRuntime(options)
    expect(runtime.getRemoteSession(first.id)).toEqual({ ...first, lifecycle: 'disconnected' })
    expect(await runtime.attachRemoteSession(selector)).toEqual(first)
    current.remote.ownerInstanceId = '00000000-0000-4000-8000-000000000006'
    const reattached = await runtime.attachRemoteSession(selector)
    expect(reattached.id).toBe(first.id)
    expect(reattached.generation).toBe(first.generation + 1)
    runtime = registerProjectSessionRuntime(options)
    current.remote.ownerInstanceId = first.remote.ownerInstanceId
    await expect(runtime.attachRemoteSession(selector)).rejects.toThrow('superseded')
    current.remote.ownerInstanceId = reattached.remote.ownerInstanceId
    current.remote.childAttemptId = 'att_01ARZ3NDEKTSV4RRFFQ69G5FAW'
    await expect(runtime.attachRemoteSession(selector)).rejects.toThrow()
    expect(runtime.getRemoteSession(first.id)).toEqual({ ...reattached, lifecycle: 'disconnected' })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('remote attach refuses cross-workspace, changed owner and revoked scope without writes', async () => {
  for (const fault of ['workspace', 'owner', 'revoked'] as const) {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-remote-refusal-'))
    let reads = 0
    let scopeChecks = 0
    const runtime = registerProjectSessionRuntime({
      authority: { registerCommandProvider() {} },
      dataDir,
      scope,
      async readRemoteChild() {
        const value = evidence()
        reads++
        if (fault === 'workspace') value.workspaceId = '00000000-0000-4000-8000-000000000099'
        if (fault === 'owner' && reads === 2)
          value.remote.ownerInstanceId = '00000000-0000-4000-8000-000000000006'
        return value
      },
      assertRemoteScopeCurrent() {
        if (fault === 'revoked' && ++scopeChecks === 2) throw new Error('revoked')
      },
    })
    try {
      await expect(runtime.attachRemoteSession(selector)).rejects.toThrow()
      expect(runtime.workspaceDeletionSessions()).toEqual([])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
})

test('remote attach command reauthorizes its channel before storing', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-remote-channel-'))
  let revoked = false
  const runtime = registerProjectSessionRuntime({
    authority: {
      registerCommandProvider() {},
      async reauthorizeCommand() {
        return () => {
          if (revoked) throw new Error('revoked')
        }
      },
    } as never,
    dataDir,
    scope,
    readRemoteChild: async () => evidence(),
    assertRemoteScopeCurrent() {},
  })
  try {
    const attach = runtime.providers['dev.session.attachRemote']!
    const command = { scope, body: selector } as never
    revoked = true
    await expect(
      attach(command, { channelId: 'channel', clientCredentialId: 'credential' })
    ).rejects.toThrow('revoked')
    revoked = false
    const value = await attach(command, { channelId: 'channel', clientCredentialId: 'credential' })
    expect(value).toMatchObject({ kind: 'control_plane_remote', projection: 'remote_read_only' })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('signed channel attach rejects revocation during product read and never stores a session', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-remote-signed-'))
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const runtime = registerProjectSessionRuntime({
    authority,
    dataDir,
    scope,
    readRemoteChild: async () => {
      entered()
      await gate
      return evidence()
    },
    assertRemoteScopeCurrent() {},
  })
  try {
    const at = Date.now()
    const identity = authority.handshake(
      {
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap: authority.issueLaunchBootstrap(),
        supportedProtocolVersions: ['1'],
        nonce: randomBytes(16).toString('base64url'),
        issuedAt: new Date(at).toISOString(),
        expiresAt: new Date(at + 30000).toISOString(),
      },
      { trusted: true }
    )
    if (!identity.ok) throw new Error('handshake refused')
    const command: DevCommand = {
      schemaVersion: 1,
      operation: 'dev.session.attachRemote',
      requestId: randomUUID(),
      nonce: randomBytes(16).toString('base64url'),
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + 30000).toISOString(),
      scope,
      capabilities: ['dev.session.read'],
      body: selector,
    }
    const frame = {
      channelId: identity.channelId,
      clientCredentialId: identity.clientCredentialId,
      command,
    }
    const proof = createHmac('sha256', Buffer.from(identity.clientSecret, 'base64url'))
      .update(devCommandProofMessage(frame), 'utf8')
      .digest('base64url')
    const pending = authority.execute({ ...frame, proof }, { trusted: true })
    await started
    authority.revokeAllChannels()
    release()
    const reply = await pending
    expect(reply.ok).toBe(false)
    expect(runtime.workspaceDeletionSessions()).toEqual([])
    const decoded = devOperationDecoders['dev.session.attachRemote'].request(selector)
    expect(decoded).toEqual(selector)
    const nextAt = Date.now()
    const nextIdentity = authority.handshake(
      {
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap: authority.issueLaunchBootstrap(),
        supportedProtocolVersions: ['1'],
        nonce: randomBytes(16).toString('base64url'),
        issuedAt: new Date(nextAt).toISOString(),
        expiresAt: new Date(nextAt + 30000).toISOString(),
      },
      { trusted: true }
    )
    if (!nextIdentity.ok) throw new Error('second handshake refused')
    const nextCommand = {
      ...command,
      requestId: randomUUID(),
      nonce: randomBytes(16).toString('base64url'),
      issuedAt: new Date(nextAt).toISOString(),
      expiresAt: new Date(nextAt + 30000).toISOString(),
    }
    const nextFrame = {
      channelId: nextIdentity.channelId,
      clientCredentialId: nextIdentity.clientCredentialId,
      command: nextCommand,
    }
    const nextProof = createHmac('sha256', Buffer.from(nextIdentity.clientSecret, 'base64url'))
      .update(devCommandProofMessage(nextFrame), 'utf8')
      .digest('base64url')
    const accepted = await authority.execute({ ...nextFrame, proof: nextProof }, { trusted: true })
    const parsed = devOperationDecoders['dev.session.attachRemote'].reply(accepted)
    if (!parsed.ok) throw new Error(`attach refused: ${parsed.error.code}`)
    expect(parsed.value).toMatchObject({
      kind: 'control_plane_remote',
      projection: 'remote_read_only',
    })
  } finally {
    release()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
