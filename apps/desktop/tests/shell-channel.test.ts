// The M10 channel boundary (issue #33): no loopback or browsed-page privilege.
// The gateway must refuse unauthenticated, cross-origin, rebinding, replayed,
// and tampered traffic before it reaches the command surface, and the
// authenticated paths must round-trip the pinned desktop command families
// without changing their observable contracts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  devStreamAttachProofMessage,
  type DevCommand,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import {
  createChannelAuthority,
  LEGACY_INVOKE_PROOF_CONTEXT,
} from '../shell/src/dev-runtime/channel/authority'
import { createChannelGateway, type BridgeResult } from '../shell/src/dev-runtime/channel/server'
import {
  DESKTOP_MENU_OPEN_SETTINGS_EVENT,
  installStandardApplicationMenu,
  menuActionHandler,
  OPEN_SETTINGS_MENU_ACTION,
} from '../shell/src/native-menu'
import { createStreamInbound, encodeStreamFrame } from '../shell/src/dev-runtime/channel/wire'
import { createCommandSurface } from '../shell/src/commands'
import { createCleanupPolicyAuthority } from '../shell/src/dev-runtime/resources/policy'

/** Waits for what the bridge does on its own timers, failing by name at a bound. */
async function until(condition: () => boolean, what: string, withinMs = 2_000) {
  const deadline = performance.now() + withinMs
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4789`
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function handshakePayload(bootstrap: string, at = Date.now()) {
  return {
    schemaVersion: 1,
    method: 'dev.runtime.handshake.v1',
    requestId: randomUUID(),
    bootstrap,
    supportedProtocolVersions: ['1'],
    nonce: Buffer.from(randomUUID()).toString('base64url'),
    issuedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + 30_000).toISOString(),
  }
}

describe('trusted loopback gate', () => {
  const authority = createChannelAuthority({
    shellHost: `${SHELL_HOST}:4789`,
    shellOrigin: SHELL_ORIGIN,
  })
  const isTrustedLoopbackRequest = authority.isTrustedRequest

  test('accepts only the app window origin, including requests without fetch metadata', () => {
    expect(
      isTrustedLoopbackRequest({
        host: `${SHELL_HOST}:4789`,
        origin: SHELL_ORIGIN,
        secFetchSite: 'same-origin',
      })
    ).toBe(true)
    expect(
      isTrustedLoopbackRequest({
        host: `${SHELL_HOST}:4789`,
        origin: SHELL_ORIGIN,
        secFetchSite: 'none',
      })
    ).toBe(true)
    expect(isTrustedLoopbackRequest({ host: `${SHELL_HOST}:4789` })).toBe(false)
  })

  test('refuses rebinding, cross-origin pages, and hostile fetch metadata', () => {
    // DNS rebinding: the page's origin resolves to loopback but says so.
    expect(isTrustedLoopbackRequest({ host: 'evil.example:4789' })).toBe(false)
    // A cross-origin page in any browser context.
    expect(
      isTrustedLoopbackRequest({
        host: `${SHELL_HOST}:4789`,
        origin: 'http://evil.example',
        secFetchSite: 'cross-site',
      })
    ).toBe(false)
    expect(
      isTrustedLoopbackRequest({
        host: `${SHELL_HOST}:4789`,
        origin: 'null',
        secFetchSite: 'cross-site',
      })
    ).toBe(false)
  })
})

describe('channel authority', () => {
  test('mints a channel once per bootstrap and refuses replays', () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const bootstrap = authority.issueLaunchBootstrap()
    const reply = authority.handshake(handshakePayload(bootstrap), { trusted: true })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.protocolVersion).toBe('1')
    // The secret is exactly one 256-bit value, returned once.
    expect(Buffer.from(reply.clientSecret, 'base64url').byteLength).toBe(32)

    expect(() => authority.handshake(handshakePayload(bootstrap), { trusted: true })).toThrow(
      'bootstrap'
    )
    const counters = authority.countersSnapshot()
    expect(counters.channelUnauthenticated).toBeGreaterThan(0)
  })

  test('refuses an untrusted client context before touching the bootstrap', () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const bootstrap = authority.issueLaunchBootstrap()
    expect(() => authority.handshake(handshakePayload(bootstrap), { trusted: false })).toThrow(
      'untrusted client origin'
    )
    // The bootstrap was not burned by the refused attempt.
    const reply = authority.handshake(handshakePayload(bootstrap), { trusted: true })
    expect(reply.ok).toBe(true)
  })

  test('expires handshakes against the injected clock', () => {
    let now = 1_000_000_000_000
    const authority = createChannelAuthority({
      now: () => now,
      shellHost: SHELL_HOST,
      shellOrigin: SHELL_ORIGIN,
    })
    const bootstrap = authority.issueLaunchBootstrap()
    now += 5 * 60_000
    expect(() =>
      authority.handshake(handshakePayload(bootstrap, 1_000_000_000_000), { trusted: true })
    ).toThrow('handshake window')
  })

  test('authenticates signed legacy requests and rejects replay and tampering', () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const reply = authority.handshake(handshakePayload(authority.issueLaunchBootstrap()), {
      trusted: true,
    })
    if (!reply.ok) throw new Error('handshake failed')
    const secret = Buffer.from(reply.clientSecret, 'base64url')

    const signed = (body: string, nonce = Buffer.from(randomUUID()).toString('base64url')) => {
      const timestamp = String(Date.now())
      const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex')
      const proof = createHmac('sha256', secret)
        .update(
          [
            LEGACY_INVOKE_PROOF_CONTEXT,
            reply.channelId,
            reply.clientCredentialId,
            nonce,
            timestamp,
            bodySha256,
          ].join('\u001f')
        )
        .digest('base64url')
      return {
        headers: {
          'x-adea-channel': reply.channelId,
          'x-adea-credential': reply.clientCredentialId,
          'x-adea-nonce': nonce,
          'x-adea-timestamp': timestamp,
          'x-adea-proof': proof,
        },
        body,
      }
    }

    const first = signed('{"cmd":"adea_app_version"}')
    expect(authority.authenticateLegacyRequest(first)).toEqual({
      channelId: reply.channelId,
      clientCredentialId: reply.clientCredentialId,
    })

    // A replayed request — same nonce, same body — is refused.
    expect(() => authority.authenticateLegacyRequest(first)).toThrow('nonce')

    // A tampered body under a reused proof never verifies.
    const tampered = { headers: { ...first.headers }, body: '{"cmd":"desktop_auth_start"}' }
    expect(() => authority.authenticateLegacyRequest(tampered)).toThrow()

    // A wrong credential is unknown even when the channel id exists.
    expect(() =>
      authority.authenticateLegacyRequest({
        headers: { ...first.headers, 'x-adea-credential': randomUUID() },
        body: first.body,
      })
    ).toThrow('credential')
  })

  test('stops holding expired stream grants and the nonces of pages that are gone', async () => {
    let now = Date.now()
    const authority = createChannelAuthority({
      now: () => now,
      shellHost: SHELL_HOST,
      shellOrigin: SHELL_ORIGIN,
    })
    authority.registerCommandProvider('dev.capability.snapshot', () => null as never)
    // A day of page loads, each running a command and opening a few streams.
    for (let load = 0; load < 24 * 6; load += 1) {
      const reply = authority.handshake(handshakePayload(authority.issueLaunchBootstrap(), now), {
        trusted: true,
      })
      if (!reply.ok) throw new Error('handshake failed')
      const identity = {
        channelId: reply.channelId,
        clientCredentialId: reply.clientCredentialId,
      }
      const command = {
        schemaVersion: 1,
        operation: 'dev.capability.snapshot',
        requestId: randomUUID(),
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 30_000).toISOString(),
        scope: SCOPE,
        capabilities: [],
        body: {},
      } as unknown as DevCommand
      const executed = await authority.execute(
        {
          ...identity,
          command,
          proof: createHmac('sha256', Buffer.from(reply.clientSecret, 'base64url'))
            .update(devCommandProofMessage({ ...identity, command }))
            .digest('base64url'),
        },
        { trusted: true }
      )
      expect(executed.ok).toBe(true)
      for (let stream = 0; stream < 5; stream += 1)
        authority.mintStreamGrant({
          identity,
          protocol: 'terminal-bytes-v1',
          scope: SCOPE,
          resource: { kind: 'terminal', id: randomUUID(), generation: 1 },
          direction: 'read',
        })
      now += 10 * 60_000
    }
    expect(authority.heldCredentials()).toEqual({ grants: 5, nonces: 1 })
  })

  test('executes authorized dev.* frames and denies everything else', async () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const reply = authority.handshake(handshakePayload(authority.issueLaunchBootstrap()), {
      trusted: true,
    })
    if (!reply.ok) throw new Error('handshake failed')
    const secret = Buffer.from(reply.clientSecret, 'base64url')

    const frame = (command: DevCommand) => ({
      channelId: reply.channelId,
      clientCredentialId: reply.clientCredentialId,
      command,
      proof: createHmac('sha256', secret)
        .update(
          devCommandProofMessage({
            channelId: reply.channelId,
            clientCredentialId: reply.clientCredentialId,
            command,
          })
        )
        .digest('base64url'),
    })
    const snapshotCommand = (overrides?: Partial<DevCommand>): DevCommand =>
      ({
        schemaVersion: 1,
        operation: 'dev.capability.snapshot',
        requestId: randomUUID(),
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        scope: SCOPE,
        capabilities: [],
        body: {},
        ...overrides,
      }) as DevCommand

    authority.registerCommandProvider('dev.capability.snapshot', (command) =>
      authority.capabilitySnapshot(command.scope, {
        channelId: reply.channelId,
        clientCredentialId: reply.clientCredentialId,
      })
    )

    const good = await authority.execute(frame(snapshotCommand()), { trusted: true })
    expect(good.ok).toBe(true)
    if (good.ok) {
      // The shell's own window holds the machine's full capability catalog:
      // the projection gates UI availability, while the real authorization
      // lives in scope admission and the command providers.
      expect(good.value.scope).toEqual(SCOPE)
      expect(good.value.granted).toContain('dev.appearance.read')
      expect(good.value.granted).toContain('dev.files.read')
      expect(good.value.granted).toContain('dev.terminal.attach')
      expect(good.value.granted.length).toBeGreaterThan(20)
      expect(good.value.unavailable).toEqual([])
    }

    // A valid frame whose proof was computed over a different command is
    // refused: the MAC binds the exact canonical command content.
    const commandA = snapshotCommand()
    const commandB = snapshotCommand()
    const proofForA = frame(commandA).proof
    const swapped = await authority.execute(
      {
        channelId: reply.channelId,
        clientCredentialId: reply.clientCredentialId,
        command: commandB,
        proof: proofForA,
      },
      { trusted: true }
    )
    expect(swapped).toMatchObject({ ok: false, error: { code: 'identity_mismatch' } })

    // A frame that fails envelope validation is typed, never a generic 500.
    const malformed = await authority.execute(
      frame(snapshotCommand({ idempotencyKey: 'x'.repeat(129) })),
      { trusted: true }
    )
    expect(malformed.ok).toBe(false)

    // A bare command (no channel frame) is rejected — the host does not
    // accept unframed DevCommands.
    const bare = await authority.execute(snapshotCommand(), { trusted: true })
    expect(bare.ok).toBe(false)

    // An expired command is refused.
    const expired = await authority.execute(
      frame(
        snapshotCommand({
          issuedAt: new Date(Date.now() - 120_000).toISOString(),
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        })
      ),
      { trusted: true }
    )
    expect(expired).toMatchObject({ ok: false, error: { code: 'token_expired' } })

    // A replayed nonce is refused even though the proof still verifies.
    const replayedCommand = snapshotCommand()
    await authority.execute(frame(replayedCommand), { trusted: true })
    const replayed = await authority.execute(frame(replayedCommand), { trusted: true })
    expect(replayed).toMatchObject({ ok: false, error: { code: 'replay_rejected' } })

    // An unregistered operation is denied by default.
    const unavailable = await authority.execute(
      frame({
        ...snapshotCommand(),
        operation: 'dev.project.list',
        capabilities: ['dev.project.read'],
        body: { limit: 10 },
      }),
      { trusted: true }
    )
    expect(unavailable).toMatchObject({ ok: false, error: { code: 'capability_unavailable' } })
  })

  test('routes createDraft through the channel with the dedicated policyExpiresAt field', async () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const reply = authority.handshake(handshakePayload(authority.issueLaunchBootstrap()), {
      trusted: true,
    })
    if (!reply.ok) throw new Error('handshake failed')
    const secret = Buffer.from(reply.clientSecret, 'base64url')
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-policy-route-'))
    createCleanupPolicyAuthority({
      authority,
      dataDir,
      now: () => Date.parse('2026-10-09T00:00:00.000Z'),
      randomId: () => randomUUID(),
      scope: SCOPE,
    })
    const frame = (command: DevCommand) => ({
      channelId: reply.channelId,
      clientCredentialId: reply.clientCredentialId,
      command,
      proof: createHmac('sha256', secret)
        .update(
          devCommandProofMessage({
            channelId: reply.channelId,
            clientCredentialId: reply.clientCredentialId,
            command,
          })
        )
        .digest('base64url'),
    })
    const draft = (body: Record<string, unknown>) =>
      frame({
        schemaVersion: 1,
        operation: 'dev.cleanupPolicy.createDraft',
        requestId: randomUUID(),
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        scope: SCOPE,
        capabilities: ['dev.cleanup.approve'],
        body: {
          projectId: 'proj-1',
          name: 'auto-clean merged',
          predicates: [{ kind: 'clean' }],
          allowedSteps: ['prune_retained_data'],
          ...body,
        },
      } as DevCommand)
    try {
      const created = await authority.execute(
        draft({ policyExpiresAt: '2026-10-10T00:00:00.000Z' }),
        { trusted: true }
      )
      expect(created.ok).toBe(true)
      if (created.ok)
        expect(created.value).toMatchObject({
          expiresAt: '2026-10-10T00:00:00.000Z',
          state: 'draft',
        })
      // The request decoder refuses a malformed dedicated lifetime before the
      // provider: the channel surfaces its typed public refusal, never a crash.
      const malformed = await authority.execute(draft({ policyExpiresAt: 'not-a-date' }), {
        trusted: true,
      })
      expect(malformed).toMatchObject({
        ok: false,
        error: { code: 'invalid_state', message: 'command frame was malformed' },
      })
      // A well-formed but non-future lifetime reaches the provider and refuses
      // with the exact typed contract message.
      const past = await authority.execute(draft({ policyExpiresAt: '2026-10-08T00:00:00.000Z' }), {
        trusted: true,
      })
      expect(past).toMatchObject({
        ok: false,
        error: {
          code: 'invalid_state',
          message: 'the policy expiry must be a valid future timestamp',
        },
      })
      // The transport authority field stays forbidden in the body: a forged
      // expiresAt is refused by the shared decoder, never injected as authority.
      const forged = await authority.execute(draft({ expiresAt: '2026-10-10T00:00:00.000Z' }), {
        trusted: true,
      })
      expect(forged).toMatchObject({
        ok: false,
        error: { code: 'invalid_state', message: 'command frame was malformed' },
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('stream grants attach exactly once through the registered provider', () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const reply = authority.handshake(handshakePayload(authority.issueLaunchBootstrap()), {
      trusted: true,
    })
    if (!reply.ok) throw new Error('handshake failed')
    const identity = {
      channelId: reply.channelId,
      clientCredentialId: reply.clientCredentialId,
    }
    const secret = Buffer.from(reply.clientSecret, 'base64url')
    authority.registerStreamProvider('terminal-bytes-v1')

    const grant = authority.mintStreamGrant({
      identity,
      protocol: 'terminal-bytes-v1',
      scope: SCOPE,
      resource: { kind: 'terminal', id: 'terminal-1', generation: 3 },
      direction: 'write',
      maxFrameBytes: 1024,
    })
    expect(grant.fromSequence).toBe('0')

    const attach = {
      schemaVersion: 1,
      grantId: grant.grantId,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      fromSequence: '0',
      proof: '',
    }
    attach.proof = createHmac('sha256', secret)
      .update(devStreamAttachProofMessage({ channelId: identity.channelId, attach }))
      .digest('base64url')

    const attached = authority.attachStream({ identity, attach })
    expect(attached.grantId).toBe(grant.grantId)

    // The consumed grant never attaches again, even with a fresh proof.
    const replay = {
      ...attach,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
    }
    replay.proof = createHmac('sha256', secret)
      .update(devStreamAttachProofMessage({ channelId: identity.channelId, attach: replay }))
      .digest('base64url')
    expect(() => authority.attachStream({ identity, attach: replay })).toThrow('consumed')

    // A live grant minted for one channel cannot be attached from another.
    const other = authority.handshake(handshakePayload(authority.issueLaunchBootstrap()), {
      trusted: true,
    })
    if (!other.ok) throw new Error('second handshake failed')
    const otherIdentity = {
      channelId: other.channelId,
      clientCredentialId: other.clientCredentialId,
    }
    const foreignGrant = authority.mintStreamGrant({
      identity,
      protocol: 'terminal-bytes-v1',
      scope: SCOPE,
      resource: { kind: 'terminal', id: 'terminal-2', generation: 1 },
      direction: 'write',
    })
    const foreignAttach = {
      schemaVersion: 1,
      grantId: foreignGrant.grantId,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      fromSequence: '0',
      proof: '',
    }
    foreignAttach.proof = createHmac('sha256', Buffer.from(other.clientSecret, 'base64url'))
      .update(
        devStreamAttachProofMessage({ channelId: otherIdentity.channelId, attach: foreignAttach })
      )
      .digest('base64url')
    expect(() =>
      authority.attachStream({ identity: otherIdentity, attach: foreignAttach })
    ).toThrow('bound to another channel')
  })

  test('audit records and counters never contain secret material', () => {
    const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
    const bootstrap = authority.issueLaunchBootstrap()
    authority.handshake(handshakePayload(bootstrap), { trusted: true })
    // A replayed bootstrap is refused and recorded without ever echoing it.
    expect(() => authority.handshake(handshakePayload(bootstrap), { trusted: true })).toThrow()
    const dump = JSON.stringify({
      audit: authority.auditSnapshot(),
      ...authority.countersSnapshot(),
    })
    expect(dump).not.toContain(bootstrap)
    expect(dump).not.toContain('"clientSecret"')
    expect(dump).toContain('handshake_accepted')
    expect(dump).toContain('handshake_refused')
  })
})

describe('channel gateway', () => {
  let dataDir: string
  let authority: ReturnType<typeof createChannelAuthority>
  let gateway!: ReturnType<typeof createChannelGateway>
  let server: Bun.Server | undefined
  let origin: string
  const presentationHints: Array<string | undefined> = []

  const bootstrap = () => gateway.bootstrapToken()

  async function handshake(bootstrapValue: string) {
    const response = await fetch(`${origin}/__adea/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap: bootstrapValue,
        supportedProtocolVersions: ['1'],
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }),
    })
    return { status: response.status, reply: (await response.json()) as Record<string, unknown> }
  }

  function signedInvoke(
    reply: { channelId: string; clientCredentialId: string; clientSecret: string },
    cmd: string,
    args?: Record<string, unknown>
  ) {
    const body = JSON.stringify({ cmd, args: args ?? null })
    const timestamp = String(Date.now())
    const nonce = Buffer.from(randomUUID()).toString('base64url')
    const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    const proof = createHmac('sha256', Buffer.from(reply.clientSecret, 'base64url'))
      .update(
        [
          LEGACY_INVOKE_PROOF_CONTEXT,
          reply.channelId,
          reply.clientCredentialId,
          nonce,
          timestamp,
          bodySha256,
        ].join('\u001f')
      )
      .digest('base64url')
    return fetch(`${origin}/__adea/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-adea-channel': reply.channelId,
        'x-adea-credential': reply.clientCredentialId,
        'x-adea-nonce': nonce,
        'x-adea-timestamp': timestamp,
        'x-adea-proof': proof,
        origin,
      },
      body,
    })
  }

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-channel-'))
    // Bun picks the test port at bind time; the fetch closure reads the
    // gateway late so the authority can pin the real host:port.
    server = Bun.serve({
      hostname: SHELL_HOST,
      port: 0,
      fetch: (request, bunServer) =>
        gateway.handle(request, (req, data) => bunServer.upgrade(req, { data })),
      // Stable delegating handlers: Bun captures this object at serve time,
      // and the gateway exists only once the ephemeral port is known.
      websocket: {
        open: (socket) => gateway?.websockets.open(socket),
        message: (socket, message) => gateway?.websockets.message(socket, message),
        close: (socket) => gateway?.websockets.close(socket),
      },
    })
    const shellHost = `${SHELL_HOST}:${server.port}`
    const shellOrigin = `http://${SHELL_HOST}:${server.port}`
    origin = shellOrigin
    authority = createChannelAuthority({ shellHost, shellOrigin })
    gateway = createChannelGateway({
      authority,
      invoke: createCommandSurface(dataDir, {
        authorizedWorkspaceId: () => 'workspace-1',
        onChatPresentation: (sessionId) => presentationHints.push(sessionId),
      }) as (cmd: string, args?: Record<string, unknown>) => BridgeResult | Promise<BridgeResult>,
      shellOrigin,
    })
  })

  afterAll(() => {
    server?.stop(true)
    rmSync(dataDir, { force: true, recursive: true })
  })

  test('bounds handshake bodies in streamed UTF-8 bytes before reading the rest', async () => {
    let cancelled = false
    let pulls = 0
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1
          if (pulls === 1) controller.enqueue(new TextEncoder().encode('é'.repeat(33_000)))
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 }
    )
    const request = new Request(`${origin}/__adea/handshake`, {
      method: 'POST',
      headers: { origin, host: `${SHELL_HOST}:${server!.port}` },
      body,
      duplex: 'half',
    } as RequestInit)
    // A handler that waits for the rest of the body never answers, and the test times out.
    const result = await gateway.handle(request, () => false)
    expect(result.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(pulls).toBe(1)
  })

  test('returns 413 even when an oversized body cancellation never settles', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(65_537))
        },
        cancel() {
          cancelled = true
          return new Promise<void>(() => {})
        },
      },
      { highWaterMark: 0 }
    )
    const request = new Request(`${origin}/__adea/handshake`, {
      method: 'POST',
      headers: { origin, host: `${SHELL_HOST}:${server!.port}` },
      body,
      duplex: 'half',
    } as RequestInit)
    // A handler that waits for the rest of the body never answers, and the test times out.
    const result = await gateway.handle(request, () => false)
    expect(result.status).toBe(413)
    expect(cancelled).toBe(true)
  })

  test('returns 413 when oversized-body cancellation rejects', async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(65_537))
        },
        cancel() {
          return Promise.reject(new Error('cancel failed'))
        },
      },
      { highWaterMark: 0 }
    )
    const request = new Request(`${origin}/__adea/handshake`, {
      method: 'POST',
      headers: { origin, host: `${SHELL_HOST}:${server!.port}` },
      body,
      duplex: 'half',
    } as RequestInit)
    expect((await gateway.handle(request, () => false)).status).toBe(413)
  })

  test('rejects multibyte handshake and invoke bodies beyond their byte limits', async () => {
    for (const [path, count] of [
      ['handshake', 33_000],
      ['invoke', 132_000],
    ] as const) {
      const response = await fetch(`${origin}/__adea/${path}`, {
        method: 'POST',
        headers: { origin },
        body: 'é'.repeat(count),
      })
      expect(response.status).toBe(413)
      expect(await response.json()).toMatchObject({ error: { code: 'limit_exceeded' } })
    }
  })

  test('serves the bridge script without embedding secrets', async () => {
    const response = await fetch(`${origin}/__adea/bridge.js`, { headers: { origin } })
    expect(response.status).toBe(200)
    const script = await response.text()
    expect(script).toContain('__adeaDesktop')
    expect(script).toContain(LEGACY_INVOKE_PROOF_CONTEXT)
    expect(script).not.toContain(bootstrap())
  })

  test('refuses unauthenticated invoke and dev.* names on the legacy path', async () => {
    const refused = await fetch(`${origin}/__adea/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: `${SHELL_HOST}:${server.port}`,
        origin,
      },
      body: '{"cmd":"adea_app_version"}',
    })
    expect(refused.status).toBe(401)

    const handshakeResult = await handshake(bootstrap())
    expect(handshakeResult.reply.ok).toBe(true)
    const reply = handshakeResult.reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    const devRouted = await signedInvoke(reply, 'dev.capability.snapshot')
    expect(devRouted.status).toBe(200)
    expect(await devRouted.json()).toMatchObject({ ok: false })
  })

  test('accepts presentation hints only through the signed legacy invoke path', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }

    const refused = await fetch(`${origin}/__adea/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ cmd: 'desktop_chat_presentation', args: { focusedSessionId: 'x' } }),
    })
    expect(refused.status).toBe(401)
    expect(presentationHints).toEqual([])

    const accepted = await signedInvoke(identity, 'desktop_chat_presentation', {
      focusedSessionId: 'session-1',
    })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true, value: null })
    expect(presentationHints).toEqual(['session-1'])

    const unicode = await signedInvoke(identity, 'desktop_chat_presentation', {
      focusedSessionId: 'séance-🦊',
    })
    expect(unicode.status).toBe(200)
    expect(await unicode.json()).toEqual({ ok: true, value: null })
    expect(presentationHints).toEqual(['session-1', 'séance-🦊'])
  })

  test('round-trips the pinned command families over the guarded invoke path', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }

    const version = (await (
      await signedInvoke(identity, 'adea_app_version')
    ).json()) as BridgeResult
    expect(version.ok).toBe(true)

    const created = (await (
      await signedInvoke(identity, 'local_content_create', {
        input: {
          contentType: 'task_objective',
          plaintext: 'channel-bound private content',
          sensitivity: 'restricted',
          storagePolicy: 'local_authority',
          synchronizationPolicy: 'local_only',
          workspaceId: 'workspace-1',
        },
      })
    ).json()) as BridgeResult
    expect(created.ok).toBe(true)

    // A contentId is an identity, never a path: traversal attempts fail.
    const traversal = (await (
      await signedInvoke(identity, 'local_content_read', {
        input: { contentId: '../../secrets', workspaceId: 'workspace-1' },
      })
    ).json()) as BridgeResult
    expect(traversal.ok).toBe(false)

    const unknown = (await (
      await signedInvoke(identity, 'desktop_surprise')
    ).json()) as BridgeResult
    expect(unknown).toMatchObject({ ok: false })
  })

  test('concurrent signed content mutations admit only one per revision', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    for (const operation of ['update', 'delete']) {
      const created = (await (
        await signedInvoke(identity, 'local_content_create', {
          input: {
            workspaceId: 'workspace-1',
            plaintext: 'synthetic content',
            contentType: 'private_field',
          },
        })
      ).json()) as { ok: true; value: { id: string } }
      expect(created.ok).toBe(true)
      const input = {
        workspaceId: 'workspace-1',
        contentId: created.value.id,
        expectedRevision: 1,
        plaintext: 'new content',
      }
      const responses = await Promise.all([
        signedInvoke(identity, `local_content_${operation}`, { input }),
        signedInvoke(identity, `local_content_${operation}`, { input }),
      ])
      const results = await Promise.all(responses.map((response) => response.json()))
      expect(results.filter((result: { ok: boolean }) => result.ok)).toHaveLength(1)
      expect(results.filter((result: { ok: boolean }) => !result.ok)).toHaveLength(1)
    }
  })

  test('event tokens are single use on the SSE path', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    const body = JSON.stringify({ event: 'desktop-auth-callback-ready' })
    const timestamp = String(Date.now())
    const nonce = Buffer.from(randomUUID()).toString('base64url')
    const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    const proof = createHmac('sha256', Buffer.from(identity.clientSecret, 'base64url'))
      .update(
        [
          LEGACY_INVOKE_PROOF_CONTEXT,
          identity.channelId,
          identity.clientCredentialId,
          nonce,
          timestamp,
          bodySha256,
        ].join('\u001f')
      )
      .digest('base64url')
    const minted = (await (
      await fetch(`${origin}/__adea/events-token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-adea-channel': identity.channelId,
          'x-adea-credential': identity.clientCredentialId,
          'x-adea-nonce': nonce,
          'x-adea-timestamp': timestamp,
          'x-adea-proof': proof,
          origin,
        },
        body,
      })
    ).json()) as { token: string }

    // A token minted for one event cannot be substituted into another event
    // stream, even when the channel and token are otherwise valid.
    const wrongEvent = await fetch(
      `${origin}/__adea/events?event=demo&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${minted.token}`,
      { headers: { origin } }
    )
    expect(wrongEvent.status).toBe(401)

    const first = await fetch(
      `${origin}/__adea/events?event=desktop-auth-callback-ready&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${minted.token}`,
      { headers: { origin } }
    )
    expect(first.status).toBe(200)
    await first.body?.cancel()
    const second = await fetch(
      `${origin}/__adea/events?event=desktop-auth-callback-ready&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${minted.token}`,
      { headers: { origin } }
    )
    expect(second.status).toBe(401)
  })

  test('concurrent event subscriptions each keep their own token', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    const mint = async (event: string) => {
      const body = JSON.stringify({ event })
      const timestamp = String(Date.now())
      const nonce = Buffer.from(randomUUID()).toString('base64url')
      const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex')
      const proof = createHmac('sha256', Buffer.from(identity.clientSecret, 'base64url'))
        .update(
          [
            LEGACY_INVOKE_PROOF_CONTEXT,
            identity.channelId,
            identity.clientCredentialId,
            nonce,
            timestamp,
            bodySha256,
          ].join('\u001f')
        )
        .digest('base64url')
      const response = await fetch(`${origin}/__adea/events-token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-adea-channel': identity.channelId,
          'x-adea-credential': identity.clientCredentialId,
          'x-adea-nonce': nonce,
          'x-adea-timestamp': timestamp,
          'x-adea-proof': proof,
          origin,
        },
        body,
      })
      return ((await response.json()) as { token: string }).token
    }
    const open = (event: string, token: string) =>
      fetch(
        `${origin}/__adea/events?event=${event}&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}`,
        { headers: { origin } }
      )
    // A page subscribes to several events at once, so every mint lands before any is used. One shared
    // slot let the last mint overwrite the others and their subscriptions were refused.
    const [a, b, c] = await Promise.all([
      mint('desktop-auth-callback-ready'),
      mint('git.statusInvalidated'),
      mint('desktop-menu-open-settings'),
    ])
    for (const [event, token] of [
      ['desktop-auth-callback-ready', a],
      ['git.statusInvalidated', b],
      ['desktop-menu-open-settings', c],
    ] as const) {
      const response = await open(event, token)
      expect(response.status).toBe(200)
      await response.body?.cancel()
    }
    // Each is still single use.
    expect((await open('git.statusInvalidated', b)).status).toBe(401)
  })

  test('choosing Settings… in the native menu reaches a subscribed page after the click returns', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    const body = JSON.stringify({ event: DESKTOP_MENU_OPEN_SETTINGS_EVENT })
    const timestamp = String(Date.now())
    const nonce = Buffer.from(randomUUID()).toString('base64url')
    const proof = createHmac('sha256', Buffer.from(identity.clientSecret, 'base64url'))
      .update(
        [
          LEGACY_INVOKE_PROOF_CONTEXT,
          identity.channelId,
          identity.clientCredentialId,
          nonce,
          timestamp,
          createHash('sha256').update(body, 'utf8').digest('hex'),
        ].join('\u001f')
      )
      .digest('base64url')
    const minted = await fetch(`${origin}/__adea/events-token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-adea-channel': identity.channelId,
        'x-adea-credential': identity.clientCredentialId,
        'x-adea-nonce': nonce,
        'x-adea-timestamp': timestamp,
        'x-adea-proof': proof,
        origin,
      },
      body,
    })
    const { token } = (await minted.json()) as { token: string }
    // The page's stream, read the way its EventSource reads it.
    const stream = await fetch(
      `${origin}/__adea/events?event=${DESKTOP_MENU_OPEN_SETTINGS_EVENT}&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}`,
      { headers: { origin } }
    )
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const nextPayload = async (): Promise<unknown> => {
      for (;;) {
        const match = /data: (\{"payload":.*\})\n\n/.exec(received)
        if (match) {
          received = received.slice(match.index + match[0].length)
          return (JSON.parse(match[1]!) as { payload: unknown }).payload
        }
        const chunk = await reader.read()
        if (chunk.done) throw new Error('the event stream closed')
        received += decoder.decode(chunk.value)
      }
    }

    // The shell wiring, with the native menu standing in for Electrobun's.
    let nativeClick: ((event: unknown) => void) | undefined
    const order: string[] = []
    installStandardApplicationMenu({
      applicationMenu: {
        setApplicationMenu: () => undefined,
        on: (_name, handler) => void (nativeClick = handler),
      },
      name: 'Adea',
      platform: 'darwin',
      variant: 'full',
      log: () => undefined,
      onAction: menuActionHandler({
        publish: (event, payload) => {
          order.push('publish')
          gateway.publish(event, payload)
        },
        log: () => undefined,
      }),
    })
    nativeClick!({ data: { action: OPEN_SETTINGS_MENU_ACTION } })
    // The native callback has returned and nothing has happened yet: the shell never works inside it.
    expect(order).toEqual([])
    expect(await nextPayload()).toBeNull()
    expect(order).toEqual(['publish'])
    await reader.cancel()
  })

  test('carries handshake, execute, and stream frames over the full-duplex channel', async () => {
    gateway.registerStreamHandler('terminal-bytes-v1', (session) => {
      session.onFrame = (frame) => {
        if (frame.type === 'input') {
          session.send({ type: 'data', sequence: frame.sequence, bytes: frame.bytes })
        }
      }
    })
    const ws = new WebSocket(`ws://${SHELL_HOST}:${server.port}/__adea/channel`, {
      headers: { Origin: origin },
    })
    const messages: { data: string | Uint8Array; binary: boolean }[] = []
    const waiters: ((message: { data: string | Uint8Array; binary: boolean }) => void)[] = []
    let closed: ((code: number) => void) | undefined
    ws.addEventListener('message', (event) => {
      const entry = {
        data: event.data as string | Uint8Array,
        binary: typeof event.data !== 'string',
      }
      const waiter = waiters.shift()
      if (waiter) waiter(entry)
      else messages.push(entry)
    })
    ws.addEventListener('close', (event) => closed?.(event.code))
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve())
      ws.addEventListener('error', () => reject(new Error('websocket failed')))
    })
    await opened
    // oxlint-disable-next-line require-await
    const next = async () =>
      new Promise<{ data: string | Uint8Array; binary: boolean }>((resolve) => {
        const pending = messages.shift()
        if (pending) resolve(pending)
        else waiters.push(resolve)
      })
    ws.addEventListener('close', (event) => closed?.(event.code))

    const bootstrapValue = bootstrap()
    ws.send(
      JSON.stringify({
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap: bootstrapValue,
        supportedProtocolVersions: ['1'],
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      })
    )
    const handshakeMessage = (await next()) as { data: string }
    const handshakeReply = JSON.parse(handshakeMessage.data).reply
    expect(handshakeReply.ok).toBe(true)
    const identity = {
      channelId: handshakeReply.channelId,
      clientCredentialId: handshakeReply.clientCredentialId,
    }
    const secret = Buffer.from(handshakeReply.clientSecret, 'base64url')

    authority.registerCommandProvider('dev.capability.snapshot', (command) =>
      authority.capabilitySnapshot(command.scope, identity)
    )
    const command: DevCommand = {
      schemaVersion: 1,
      operation: 'dev.capability.snapshot',
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope: SCOPE,
      capabilities: [],
      body: {},
    }
    ws.send(
      JSON.stringify({
        method: 'dev.runtime.execute.v1',
        frame: {
          channelId: identity.channelId,
          clientCredentialId: identity.clientCredentialId,
          command,
          proof: createHmac('sha256', secret)
            .update(
              devCommandProofMessage({
                channelId: identity.channelId,
                clientCredentialId: identity.clientCredentialId,
                command,
              })
            )
            .digest('base64url'),
        },
      })
    )
    const executeMessage = (await next()) as { data: string }
    expect(JSON.parse(executeMessage.data).reply).toMatchObject({
      ok: true,
      operation: 'dev.capability.snapshot',
    })

    const grant = authority.mintStreamGrant({
      identity,
      protocol: 'terminal-bytes-v1',
      scope: SCOPE,
      resource: { kind: 'terminal', id: 'terminal-9', generation: 2 },
      direction: 'write',
      maxFrameBytes: 256,
    })
    const attach = {
      schemaVersion: 1,
      grantId: grant.grantId,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      fromSequence: '0',
      proof: '',
    }
    attach.proof = createHmac('sha256', secret)
      .update(devStreamAttachProofMessage({ channelId: identity.channelId, attach }))
      .digest('base64url')
    ws.send(JSON.stringify({ method: 'dev.runtime.stream.attach.v1', attach }))
    const openedFrame = (await next()) as { data: Uint8Array }
    const { parseStreamFrame } = await import('../shell/src/dev-runtime/channel/wire')
    expect(parseStreamFrame(new Uint8Array(openedFrame.data as Uint8Array))).toMatchObject({
      type: 'opened',
      protocol: 'terminal-bytes-v1',
      generation: 2,
    })

    const payload = new TextEncoder().encode('echo-bytes')
    ws.send(
      encodeStreamFrame({ type: 'input', sequence: '0', generation: 2, bytes: payload }),
      true
    )
    const echoed = (await next()) as { data: Uint8Array }
    expect(parseStreamFrame(new Uint8Array(echoed.data as Uint8Array))).toMatchObject({
      type: 'data',
      sequence: '0',
    })

    // An oversize client frame is refused and closes the stream. Its offset
    // continues the write cursor exactly (0 + 10 bytes).
    const closePromise = new Promise<number>((resolve) => {
      closed = resolve
    })
    ws.send(
      encodeStreamFrame({
        type: 'input',
        sequence: '10',
        generation: 2,
        bytes: new Uint8Array(300),
      }),
      true
    )
    const closedCode = await closePromise
    expect(closedCode).toBe(1013)
    ws.close()
  })

  // Omarchy device re-run (Dec 18): after a pop-out window closed, the main window could not
  // type into the session until a reload. Closing the window revoked its channels but left the
  // streams its page had attached running, so its terminal input stream could keep the terminal's
  // input. The window's streams now end with it, which lets the terminal's input go.
  test("a closed pop-out window's streams end with it; the main window's stay", async () => {
    const ended: string[] = []
    gateway.registerStreamHandler('terminal-bytes-v1', (session) => {
      session.onClose = () => ended.push(session.grant.resource.id)
    })
    const attachStream = async (bootstrapValue: string, terminalId: string) => {
      const ws = new WebSocket(`ws://${SHELL_HOST}:${server!.port}/__adea/channel`, {
        headers: { Origin: origin },
      })
      const messages: unknown[] = []
      const waiters: ((data: unknown) => void)[] = []
      ws.addEventListener('message', (event) => {
        const waiter = waiters.shift()
        if (waiter) waiter(event.data)
        else messages.push(event.data)
      })
      const closed = new Promise<number>((resolve) =>
        ws.addEventListener('close', (event) => resolve(event.code))
      )
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve())
        ws.addEventListener('error', () => reject(new Error('websocket failed')))
      })
      // oxlint-disable-next-line require-await
      const next = async () =>
        new Promise<unknown>((resolve) => {
          if (messages.length > 0) resolve(messages.shift())
          else waiters.push(resolve)
        })
      ws.send(
        JSON.stringify({
          schemaVersion: 1,
          method: 'dev.runtime.handshake.v1',
          requestId: randomUUID(),
          bootstrap: bootstrapValue,
          supportedProtocolVersions: ['1'],
          nonce: Buffer.from(randomUUID()).toString('base64url'),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        })
      )
      const reply = JSON.parse((await next()) as string).reply
      expect(reply.ok).toBe(true)
      const identity = { channelId: reply.channelId, clientCredentialId: reply.clientCredentialId }
      const grant = authority.mintStreamGrant({
        identity,
        protocol: 'terminal-bytes-v1',
        scope: SCOPE,
        resource: { kind: 'terminal', id: terminalId, generation: 1 },
        direction: 'write',
        maxFrameBytes: 256,
      })
      const attach = {
        schemaVersion: 1,
        grantId: grant.grantId,
        requestId: randomUUID(),
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        fromSequence: '0',
        proof: '',
      }
      attach.proof = createHmac('sha256', Buffer.from(reply.clientSecret, 'base64url'))
        .update(devStreamAttachProofMessage({ channelId: identity.channelId, attach }))
        .digest('base64url')
      ws.send(JSON.stringify({ method: 'dev.runtime.stream.attach.v1', attach }))
      await next()
      return { ws, closed }
    }
    const main = await attachStream(bootstrap(), 'terminal-main')
    const popOut = await attachStream(authority.issueWindowBootstrap('pop-1'), 'terminal-pop')
    expect(gateway.closeWindowStreams('pop-1')).toBe(1)
    expect(await popOut.closed).toBe(1008)
    expect(ended).toEqual(['terminal-pop'])
    expect(gateway.closeWindowStreams('pop-1')).toBe(0)
    main.ws.close()
    await main.closed
  })

  const evaluate = (
    EventSourceClass: unknown,
    request: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> = fetch
  ) => {
    const window: Record<string, unknown> = { __ADEA_LAUNCH_BOOTSTRAP__: bootstrap() }
    new Function('window', 'EventSource', 'fetch', gateway.bridgeScript())(
      window,
      EventSourceClass,
      request
    )
    return window.__adeaDesktop as {
      listen: (event: string, handler: (payload: unknown) => void) => Promise<() => void>
    }
  }

  // An EventSource that really opens the stream the bridge asked for, against the real shell.
  type LiveSource = {
    url: string
    closed: boolean
    reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    onopen: (() => void) | null
    onerror: (() => void) | null
    onmessage: ((message: { data: string }) => void) | null
  }
  const liveSources = () => {
    const sources: LiveSource[] = []
    const Source = class implements LiveSource {
      url: string
      closed = false
      reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor(url: string) {
        this.url = url
        sources.push(this)
        void fetch(url, { headers: { origin } }).then((response) => {
          if (response.status !== 200) return this.onerror?.()
          this.reader = response.body!.getReader()
          this.onopen?.()
        })
      }
      close() {
        this.closed = true
        void this.reader?.cancel()
      }
    }
    return { sources, Source }
  }

  const readFrames = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    count: number
  ): Promise<unknown[]> => {
    const decoder = new TextDecoder()
    const frames: unknown[] = []
    let received = ''
    while (frames.length < count) {
      const { value, done } = await reader.read()
      if (done) break
      received += decoder.decode(value, { stream: true })
      for (;;) {
        const match = /data: (\{.*\})\n\n/.exec(received)
        if (!match) break
        received = received.slice(match.index + match[0].length)
        const frame = JSON.parse(match[1]!) as Record<string, unknown>
        if ('payload' in frame) frames.push(frame)
      }
    }
    return frames
  }

  test('listen resolves only once the stream is connected, so work started on it is not lost', async () => {
    let open: (() => void) | undefined
    const Source = class {
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor() {
        open = () => this.onopen?.()
      }
      close() {}
    }
    const bridge = evaluate(Source)
    let resolved = false
    const pending = bridge
      .listen('desktop_file_stream', () => {})
      .then((dispose) => {
        resolved = true
        return dispose
      })
    // Let the token request finish and the stream be created, but not connect.
    await until(() => open !== undefined, 'the event stream')
    await new Promise((r) => setTimeout(r, 30))
    expect(resolved).toBe(false)
    open!()
    expect(typeof (await pending)).toBe('function')
    expect(resolved).toBe(true)
  })

  test('the shell keep-alive never reaches a handler, real events do', async () => {
    const sources: { onmessage: ((m: { data: string }) => void) | null }[] = []
    const Source = class {
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor() {
        sources.push(this)
        setTimeout(() => this.onopen?.(), 5)
      }
      close() {}
    }
    const received: unknown[] = []
    const bridge = evaluate(Source)
    await bridge.listen('desktop-menu-open-settings', (event) => void received.push(event))
    sources[0]!.onmessage?.({ data: JSON.stringify({ at: Date.now() }) })
    sources[0]!.onmessage?.({ data: 'not json' })
    expect(received).toEqual([])
    // A frame for an event nobody here listens for is not delivered either.
    sources[0]!.onmessage?.({ data: JSON.stringify({ event: 'other', payload: 1 }) })
    expect(received).toEqual([])
    sources[0]!.onmessage?.({
      data: JSON.stringify({ event: 'desktop-menu-open-settings', payload: null }),
    })
    expect(received).toEqual([{ payload: null }])
  })

  test('every listener shares one event stream, however many terminals are open', async () => {
    // A browser allows about six connections to the shell's origin. One stream per listener used
    // them all with two terminals open and every later invoke then hung.
    const { sources, Source } = liveSources()
    const bridge = evaluate(Source)
    const seen: string[] = []
    const disposers = await Promise.all([
      bridge.listen('desktop-menu-open-settings', () => void seen.push('menu')),
      bridge.listen('desktop-auth-callback-ready', () => void seen.push('auth')),
      bridge.listen('git.statusInvalidated', () => void seen.push('git')),
      ...Array.from({ length: 8 }, (_, index) =>
        bridge.listen('desktop_file_stream', () => void seen.push(`terminal-${index}`))
      ),
    ])
    expect(sources).toHaveLength(1)
    expect(sources[0]!.url).toContain('mux=1')

    // The real shell delivers each of the events on that one stream.
    const reader = sources[0]!.reader!
    gateway.publish('git.statusInvalidated', { n: 1 })
    gateway.publish('desktop_file_stream', { n: 2 })
    gateway.publish('never-subscribed', { n: 3 })
    gateway.publish('desktop-menu-open-settings', { n: 4 })
    const frames = await readFrames(reader, 3)
    expect(frames).toEqual([
      { event: 'git.statusInvalidated', payload: { n: 1 } },
      { event: 'desktop_file_stream', payload: { n: 2 } },
      { event: 'desktop-menu-open-settings', payload: { n: 4 } },
    ])
    for (const frame of frames) sources[0]!.onmessage?.({ data: JSON.stringify(frame) })
    expect(seen).toEqual([
      'git',
      ...Array.from({ length: 8 }, (_, index) => `terminal-${index}`),
      'menu',
    ])

    // Closing one terminal keeps the event for the others; closing the last one drops it.
    for (const dispose of disposers.slice(3, 10)) dispose()
    await new Promise((resolve) => setTimeout(resolve, 50))
    gateway.publish('desktop_file_stream', { n: 5 })
    expect(await readFrames(reader, 1)).toEqual([
      { event: 'desktop_file_stream', payload: { n: 5 } },
    ])
    disposers[10]!()
    const channelId = new URL(sources[0]!.url, origin).searchParams.get('channel')!
    await until(
      () => !gateway.isListening('desktop_file_stream', channelId),
      'the stream to drop the event'
    )
    gateway.publish('desktop_file_stream', { n: 6 })
    gateway.publish('git.statusInvalidated', { n: 7 })
    expect(await readFrames(reader, 1)).toEqual([
      { event: 'git.statusInvalidated', payload: { n: 7 } },
    ])
    expect(sources[0]!.closed).toBe(false)

    // A terminal opened again right after rejoins the same stream.
    const again = await bridge.listen('desktop_file_stream', () => {})
    expect(sources).toHaveLength(1)
    gateway.publish('desktop_file_stream', { n: 8 })
    expect(await readFrames(reader, 1)).toEqual([
      { event: 'desktop_file_stream', payload: { n: 8 } },
    ])
    again()
    for (const dispose of disposers.slice(0, 3)) dispose()
    expect(sources[0]!.closed).toBe(true)
  })

  test('a dropped event stream is opened again for every event still listened for', async () => {
    const { sources, Source } = liveSources()
    const resubscribed = Promise.withResolvers<void>()
    let dropped = false
    const request = async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args)
      if (dropped && args[0] === `${origin}/__adea/events-subscribe`) {
        if (response.ok) resubscribed.resolve()
        else resubscribed.reject(new Error(`event resubscription failed: ${response.status}`))
      }
      return response
    }
    const bridge = evaluate(Source, request)
    const disposeGit = await bridge.listen('git.statusInvalidated', () => {})
    const disposeStream = await bridge.listen('desktop_file_stream', () => {})
    try {
      expect(sources).toHaveLength(1)
      await sources[0]!.reader!.cancel()
      dropped = true
      sources[0]!.onerror?.()
      expect(sources[0]!.closed).toBe(true)

      // The signed second subscription can only complete after the new stream opens.
      await resubscribed.promise
      expect(sources).toHaveLength(2)
      const reader = sources[1]!.reader!
      gateway.publish('desktop_file_stream', { n: 1 })
      gateway.publish('git.statusInvalidated', { n: 2 })
      expect(
        (await readFrames(reader, 2)).map((frame) => (frame as { event: string }).event).toSorted()
      ).toEqual(['desktop_file_stream', 'git.statusInvalidated'])
    } finally {
      disposeGit()
      disposeStream()
    }
  })

  test('an event is added only to the stream of the channel that signed for it', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as {
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    const signed = async (path: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      const timestamp = String(Date.now())
      const nonce = Buffer.from(randomUUID()).toString('base64url')
      const proof = createHmac('sha256', Buffer.from(identity.clientSecret, 'base64url'))
        .update(
          [
            LEGACY_INVOKE_PROOF_CONTEXT,
            identity.channelId,
            identity.clientCredentialId,
            nonce,
            timestamp,
            createHash('sha256').update(body, 'utf8').digest('hex'),
          ].join('\u001f')
        )
        .digest('base64url')
      return fetch(`${origin}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-adea-channel': identity.channelId,
          'x-adea-credential': identity.clientCredentialId,
          'x-adea-nonce': nonce,
          'x-adea-timestamp': timestamp,
          'x-adea-proof': proof,
          origin,
        },
        body,
      })
    }
    // No stream yet: nothing to add the event to.
    expect((await signed('/__adea/events-subscribe', { event: 'demo' })).status).toBe(409)
    // An unsigned request is refused.
    const unsigned = await fetch(`${origin}/__adea/events-subscribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ event: 'demo' }),
    })
    expect(unsigned.status).toBe(401)
    const { token } = (await (await signed('/__adea/events-token', { event: 'first' })).json()) as {
      token: string
    }
    const stream = await fetch(
      `${origin}/__adea/events?event=first&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}&mux=1`,
      { headers: { origin } }
    )
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    expect(gateway.isListening('demo', identity.channelId)).toBe(false)
    expect((await signed('/__adea/events-subscribe', { event: 'demo' })).status).toBe(200)
    // The stream relay asks this before it reclaims a stream: the page is still there.
    expect(gateway.isListening('demo', identity.channelId)).toBe(true)
    expect(gateway.isListening('demo', 'another-channel')).toBe(false)
    expect((await signed('/__adea/events-subscribe', { event: '' })).status).toBe(400)
    gateway.publish('demo', 1)
    expect(await readFrames(reader, 1)).toEqual([{ event: 'demo', payload: 1 }])
    expect(
      (await signed('/__adea/events-subscribe', { event: 'demo', subscribed: false })).status
    ).toBe(200)
    gateway.publish('demo', 2)
    gateway.publish('first', 3)
    expect(await readFrames(reader, 1)).toEqual([{ event: 'first', payload: 3 }])
    expect(gateway.isListening('demo', identity.channelId)).toBe(false)
    expect(gateway.isListening('first', identity.channelId)).toBe(true)
    await reader.cancel()
    await Bun.sleep(5)
    expect(gateway.isListening('first', identity.channelId)).toBe(false)
  })

  test('a multiplexed stream whose page stopped reading holds at most its byte bound, then closes', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as { channelId: string; clientCredentialId: string }
    const { token } = authority.mintEventsToken(
      { channelId: identity.channelId, clientCredentialId: identity.clientCredentialId },
      'flood'
    )
    const stream = await fetch(
      `${origin}/__adea/events?event=flood&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}&mux=1`,
      { headers: { origin } }
    )
    expect(stream.status).toBe(200)
    // The page never reads, so every frame stays queued in the gateway until the bound refuses it.
    const frame = 'x'.repeat(64 * 1024)
    const megabyte = 1024 * 1024
    let peak = 0
    let published = 0
    while (gateway.isListening('flood', identity.channelId) && published < 1024) {
      gateway.publish('flood', frame)
      published += 1
      peak = Math.max(peak, gateway.queuedBytes(identity.channelId))
    }
    expect(gateway.isListening('flood', identity.channelId)).toBe(false)
    expect(gateway.queuedBytes(identity.channelId)).toBe(0)
    // The queue never held more than the bound, and it closed when the next frame would pass it.
    expect(peak).toBeLessThanOrEqual(8 * megabyte)
    expect(peak).toBeGreaterThan(8 * megabyte - 2 * (frame.length + 64))
    await stream.body?.cancel().catch(() => undefined)
  })

  test('a multiplexed stream whose page keeps reading is never closed by the bound', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = reply as unknown as { channelId: string; clientCredentialId: string }
    const { token } = authority.mintEventsToken(
      { channelId: identity.channelId, clientCredentialId: identity.clientCredentialId },
      'drain'
    )
    const stream = await fetch(
      `${origin}/__adea/events?event=drain&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}&mux=1`,
      { headers: { origin } }
    )
    const reader = stream.body!.getReader()
    const taken = (async () => {
      let bytes = 0
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return bytes
        bytes += chunk.value.byteLength
      }
    })()
    // 32 MiB in all, paced so the page takes each frame as it is sent. Reaching the bound would have
    // closed the stream, so a stream still listening at the end never reached it.
    const frame = 'y'.repeat(64 * 1024)
    for (let index = 0; index < 512; index += 1) {
      gateway.publish('drain', frame)
      await Bun.sleep(2)
    }
    await until(
      () => gateway.queuedBytes(identity.channelId) === 0,
      'the page to take the frames',
      10_000
    )
    expect(gateway.isListening('drain', identity.channelId)).toBe(true)
    await reader.cancel()
    await taken.catch(() => undefined)
  })

  test('a subscription the shell refuses rejects instead of looking connected', async () => {
    const Source = class {
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor() {
        setTimeout(() => this.onerror?.(), 5)
      }
      close() {}
    }
    await expect(evaluate(Source).listen('git.statusInvalidated', () => {})).rejects.toThrow(
      'event channel refused'
    )
  })

  test('listeners share one multiplexed stream and a throwing listener does not block others', async () => {
    const { sources, Source } = liveSources()
    const bridge = evaluate(Source)
    const first: unknown[] = []
    const second: unknown[] = []
    const [disposeFirst, disposeSecond, disposeOther] = await Promise.all([
      bridge.listen('desktop_file_stream', (event) => {
        first.push(event)
        throw new Error('listener failure')
      }),
      bridge.listen('desktop_file_stream', (event) => void second.push(event)),
      bridge.listen('git.statusInvalidated', () => {}),
    ])
    expect(sources).toHaveLength(1)
    const third: unknown[] = []
    const disposeThird = await bridge.listen('desktop_file_stream', (event) => third.push(event))
    expect(sources).toHaveLength(1)
    const reader = sources[0]!.reader!
    gateway.publish('desktop_file_stream', { n: 1 })
    for (const frame of await readFrames(reader, 1))
      sources[0]!.onmessage?.({ data: JSON.stringify(frame) })
    expect(first).toEqual([{ payload: { n: 1 } }])
    expect(second).toEqual([{ payload: { n: 1 } }])
    expect(third).toEqual([{ payload: { n: 1 } }])
    disposeFirst()
    disposeFirst()
    disposeThird()
    expect(sources[0]!.closed).toBe(false)
    gateway.publish('desktop_file_stream', { n: 2 })
    for (const frame of await readFrames(reader, 1))
      sources[0]!.onmessage?.({ data: JSON.stringify(frame) })
    expect(first).toHaveLength(1)
    expect(second).toEqual([{ payload: { n: 1 } }, { payload: { n: 2 } }])
    disposeSecond()
    expect(sources[0]!.closed).toBe(false)
    disposeOther()
    expect(sources[0]!.closed).toBe(true)
    const disposeAgain = await bridge.listen('desktop_file_stream', () => {})
    expect(sources).toHaveLength(2)
    disposeAgain()
  })

  test('a stream the browser gave up on is replaced for the next listener', async () => {
    const sources: { readyState: number; onerror: (() => void) | null }[] = []
    const Source = class {
      readyState = 0
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor() {
        sources.push(this)
        setTimeout(() => this.onopen?.(), 5)
      }
      close() {}
    }
    const bridge = evaluate(Source)
    await bridge.listen('desktop-menu-open-settings', () => {})
    sources[0]!.readyState = 2
    sources[0]!.onerror?.()
    await bridge.listen('desktop-menu-open-settings', () => {})
    expect(sources).toHaveLength(2)
  })

  test('a refused stream rejects every listener waiting on it, and the next listen retries', async () => {
    let refuse = true
    let created = 0
    const Source = class {
      readyState = 0
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((message: { data: string }) => void) | null = null
      constructor() {
        created += 1
        const refused = refuse
        setTimeout(() => (refused ? this.onerror?.() : this.onopen?.()), 5)
      }
      close() {}
    }
    const bridge = evaluate(Source)
    const results = await Promise.allSettled([
      bridge.listen('git.statusInvalidated', () => {}),
      bridge.listen('git.statusInvalidated', () => {}),
    ])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(created).toBe(1)
    refuse = false
    expect(typeof (await bridge.listen('git.statusInvalidated', () => {}))).toBe('function')
    expect(created).toBe(2)
  })

  test('an event stream ends once its channel is revoked', async () => {
    const { reply } = await handshake(bootstrap())
    const identity = {
      channelId: reply.channelId as string,
      clientCredentialId: reply.clientCredentialId as string,
    }
    const read = async (mux: string) => {
      const { token } = authority.mintEventsToken(identity, 'revoked-event')
      const response = await fetch(
        `${origin}/__adea/events?event=revoked-event&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}${mux}`,
        { headers: { origin } }
      )
      expect(response.status).toBe(200)
      return response.text()
    }
    const streams = [read(''), read('&mux=1')]
    const sent: string[] = []
    const closed: number[] = []
    const socket = {
      data: { identity, subscriptions: new Set<string>() },
      send: (frame: string) => void sent.push(frame),
      close: (code: number) => void closed.push(code),
    } as unknown as Parameters<typeof gateway.websockets.close>[0]
    gateway.websockets.message(
      socket,
      JSON.stringify({ method: 'dev.runtime.events.v1', payload: { subscribe: 'revoked-event' } })
    )
    await Bun.sleep(50)
    gateway.publish('revoked-event', 'before')
    authority.revokeAllChannels()
    gateway.publish('revoked-event', 'after')
    for (const text of await Promise.all(streams)) {
      expect(text).toContain('before')
      expect(text).not.toContain('after')
    }
    expect(sent).toHaveLength(1)
    expect(closed).toEqual([1008])
    expect(gateway.isListening('revoked-event', identity.channelId)).toBe(true)
    gateway.websockets.close(socket)
    expect(gateway.isListening('revoked-event', identity.channelId)).toBe(false)
  })

  test('a closed websocket stops receiving the events it subscribed to', async () => {
    const { reply } = await handshake(bootstrap())
    const sent: string[] = []
    const socket = {
      data: {
        identity: { channelId: reply.channelId, clientCredentialId: reply.clientCredentialId },
        subscriptions: new Set<string>(),
      },
      send: (frame: string) => void sent.push(frame),
      close: () => undefined,
    } as unknown as Parameters<typeof gateway.websockets.close>[0]
    gateway.websockets.message(
      socket,
      JSON.stringify({ method: 'dev.runtime.events.v1', payload: { subscribe: 'probe-event' } })
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    gateway.publish('probe-event', { n: 1 })
    expect(sent).toEqual([JSON.stringify({ method: 'dev.runtime.events.v1', payload: { n: 1 } })])
    gateway.websockets.close(socket)
    gateway.publish('probe-event', { n: 2 })
    expect(sent).toHaveLength(1)
  })

  test('evaluated bridge script performs the handshake and signs real requests', async () => {
    const window: Record<string, unknown> = { __ADEA_LAUNCH_BOOTSTRAP__: bootstrap() }
    const eventSources: { url: string; closed: boolean }[] = []
    const EventSource = class {
      url: string
      closed = false
      onmessage: ((message: { data: string }) => void) | null = null
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(url: string) {
        this.url = url
        eventSources.push(this)
        // The connection opens a moment after the constructor returns, as in a browser.
        setTimeout(() => this.onopen?.(), 5)
      }
      close() {
        this.closed = true
      }
    }
    new Function('window', 'EventSource', gateway.bridgeScript())(window, EventSource)
    const bridge = window.__adeaDesktop as {
      invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
      listen: (event: string, handler: (payload: unknown) => void) => Promise<() => void>
      devExecute: (command: DevCommand) => Promise<unknown>
    }

    const version = await bridge.invoke('adea_app_version')
    expect(typeof version).toBe('string')
    await expect(
      bridge.invoke('local_content_rotate_key', { workspaceId: 'workspace-1' })
    ).rejects.toThrow('local_content_rotation_unavailable')
    const { reply } = await handshake(bootstrap())
    const identity = reply as { channelId: string; clientCredentialId: string }
    authority.registerCommandProvider('dev.capability.snapshot', (command) =>
      authority.capabilitySnapshot(command.scope, identity)
    )
    const devReply = await bridge.devExecute({
      schemaVersion: 1,
      operation: 'dev.capability.snapshot',
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope: SCOPE,
      capabilities: [],
      body: {},
    })
    expect(devReply).toMatchObject({ ok: true, operation: 'dev.capability.snapshot' })

    // A file save carries bytes, which JSON has no form for: they reach the provider as sent.
    let written: unknown
    authority.registerCommandProvider('dev.files.write', (command) => {
      written = (command.body as { content: unknown }).content
      return null
    })
    const content = Uint8Array.from({ length: 256 }, (_, byte) => byte)
    const worktreeId = randomUUID()
    const identityOnDisk = { mtimeNs: '1', size: '1' }
    for (const sent of [content, new Uint8Array()]) {
      const saveReply = await bridge.devExecute({
        schemaVersion: 1,
        operation: 'dev.files.write',
        requestId: randomUUID(),
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        scope: SCOPE,
        capabilities: ['dev.files.write'],
        resource: { kind: 'workspace_root', id: worktreeId, generation: 1 },
        body: {
          worktreeId,
          path: { worktreeId, rootIdentity: identityOnDisk, relativePath: 'notes.txt' },
          expectedIdentity: identityOnDisk,
          content: sent,
          eolPolicy: 'preserve',
        },
      } as unknown as DevCommand)
      expect(saveReply).toMatchObject({ ok: true })
      expect(written).toBeInstanceOf(Uint8Array)
      expect(written).toEqual(sent)
    }

    // The bridge keeps its channel secret out of the window object; the
    // frozen bridge property is deliberately non-enumerable and non-writable.
    expect(Object.keys(window)).toEqual(['__ADEA_LAUNCH_BOOTSTRAP__'])
    expect('__adeaDesktop' in window).toBe(true)

    const dispose = await bridge.listen('desktop-auth-callback-ready', () => {})
    expect(eventSources).toHaveLength(1)
    expect(eventSources[0]!.url).toContain('/__adea/events?event=desktop-auth-callback-ready')
    expect(eventSources[0]!.url).toContain('token=')
    dispose()
    expect(eventSources[0]!.closed).toBe(true)
  })
})

describe('stream inbound validator', () => {
  const grant = {
    schemaVersion: 1,
    grantId: randomUUID(),
    protocol: 'terminal-bytes-v1',
    channelId: '00000000-0000-4000-8000-00000000000a',
    scope: SCOPE,
    resource: { kind: 'terminal', id: 'terminal-1', generation: 5 },
    direction: 'write',
    fromSequence: '4',
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    maxFrameBytes: 128,
  } as const

  test('write offsets must start exactly at fromSequence and advance by byte length', () => {
    const inbound = createStreamInbound(grant)
    // The first chunk lands ON the resume point (byte-offset semantics, not
    // strictly-above).
    expect(
      inbound.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    // The next chunk must continue exactly at the offset end (4 + 10).
    expect(
      inbound.accept({ type: 'input', sequence: '14', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
  })

  test('gapped, replayed, and overlapping write offsets close the stream typed', () => {
    // Gap: the offset skips bytes the cursor never received.
    const gapped = createStreamInbound(grant)
    const gapVerdict = gapped.accept({
      type: 'input',
      sequence: '9',
      generation: 5,
      bytes: new Uint8Array(10),
    })
    expect(gapVerdict).toMatchObject({ ok: false, closeCode: 'incompatible' })

    // Replay of the first offset after the cursor advanced past it, and an
    // overlap inside the first chunk's byte range.
    const replayed = createStreamInbound(grant)
    expect(
      replayed.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    expect(
      replayed.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })
    const overlapped = createStreamInbound(grant)
    expect(
      overlapped.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    expect(
      overlapped.accept({ type: 'input', sequence: '9', generation: 5, bytes: new Uint8Array(10) })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })
  })

  test('file write offsets start at fromSequence 0 (the reconciled first-chunk case)', () => {
    const fileGrant = {
      ...grant,
      protocol: 'file-bytes-v1',
      resource: { kind: 'workspace_root', id: 'wt-1', generation: 5 },
      fromSequence: '0',
    } as typeof grant
    const inbound = createStreamInbound(fileGrant)
    // The old strictly-increasing rule rejected this exact frame: its offset
    // equals the grant's fromSequence.
    expect(
      inbound.accept({ type: 'input', sequence: '0', generation: 5, bytes: new Uint8Array(4) })
    ).toEqual({ ok: true })
    expect(
      inbound.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(4) })
    ).toEqual({ ok: true })
    // A gapped chunk closes typed...
    expect(
      createStreamInbound(fileGrant).accept({
        type: 'input',
        sequence: '5',
        generation: 5,
        bytes: new Uint8Array(4),
      })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })
    // ...and so does replaying the first offset.
    const replay = createStreamInbound(fileGrant)
    expect(
      replay.accept({ type: 'input', sequence: '0', generation: 5, bytes: new Uint8Array(4) })
    ).toEqual({ ok: true })
    expect(
      replay.accept({ type: 'input', sequence: '0', generation: 5, bytes: new Uint8Array(4) })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })
  })

  test('byte-less write frames keep strictly increasing event sequences', () => {
    const inbound = createStreamInbound(grant)
    expect(
      inbound.accept({ type: 'resize', sequence: '9', generation: 5, cols: 2, rows: 2 })
    ).toEqual({ ok: true })
    // Replays of an event counter stay refused.
    expect(
      inbound.accept({ type: 'resize', sequence: '9', generation: 5, cols: 2, rows: 2 })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })

    // Event counters never fall behind bytes already consumed.
    const behind = createStreamInbound(grant)
    expect(
      behind.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    expect(
      behind.accept({ type: 'resize', sequence: '8', generation: 5, cols: 2, rows: 2 })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })

    // ...and they do not advance the offset cursor: input contiguity continues
    // at the same offset end across interleaved control frames.
    const mixed = createStreamInbound(grant)
    expect(
      mixed.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    expect(
      mixed.accept({
        type: 'gesture',
        sequence: '20',
        generation: 5,
        gesture: { kind: 'tap', x: 0.5, y: 0.5 },
      })
    ).toEqual({ ok: true })
    expect(
      mixed.accept({ type: 'input', sequence: '14', generation: 5, bytes: new Uint8Array(4) })
    ).toEqual({ ok: true })
  })

  test('enforces direction, sequence, generation, and size bounds', () => {
    const inbound = createStreamInbound(grant)
    // An offset below the resume point replays already-passed bytes.
    expect(
      inbound.accept({ type: 'input', sequence: '2', generation: 5, bytes: new Uint8Array(1) })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })

    const fresh = createStreamInbound(grant)
    expect(
      fresh.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(10) })
    ).toEqual({ ok: true })
    expect(
      fresh.accept({ type: 'input', sequence: '14', generation: 4, bytes: new Uint8Array(10) })
    ).toMatchObject({ ok: false, closeCode: 'stale_generation' })

    const sized = createStreamInbound(grant)
    expect(
      sized.accept({ type: 'input', sequence: '4', generation: 5, bytes: new Uint8Array(129) })
    ).toMatchObject({ ok: false, closeCode: 'backpressure' })
  })

  test('read grants accept only credit', () => {
    const readGrant = { ...grant, direction: 'read' } as typeof grant
    const inbound = createStreamInbound(readGrant)
    expect(
      inbound.accept({ type: 'ack', throughSequence: '4', availableCreditBytes: 1024 })
    ).toEqual({ ok: true })
    expect(
      inbound.accept({ type: 'ack', throughSequence: '3', availableCreditBytes: 1024 })
    ).toEqual({ ok: true })
    expect(
      inbound.accept({ type: 'input', sequence: '5', generation: 5, bytes: new Uint8Array(1) })
    ).toMatchObject({ ok: false, closeCode: 'incompatible' })
  })
})

describe('stream opened sequence', () => {
  test('a runtime event log numbered from 1 opens at 1 when read from the start', async () => {
    const { streamOpenedSequence } = await import('../shell/src/dev-runtime/channel/wire')
    const grant = (protocol: string, fromSequence: string) => ({ protocol, fromSequence }) as never
    expect(streamOpenedSequence(grant('runtime-events-v1', '0'))).toBe('1')
    expect(streamOpenedSequence(grant('runtime-events-v1', '7'))).toBe('7')
    expect(streamOpenedSequence(grant('terminal-bytes-v1', '0'))).toBe('0')
  })
})
