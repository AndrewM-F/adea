import { expect, test } from 'bun:test'
import { createHash, createHmac, randomUUID } from 'node:crypto'

import {
  devCommandProofMessage,
  type DevCommand,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { acceptanceDevCommandAllowed } from '../shell/src/acceptance/command-surface'
import {
  createChannelAuthority,
  LEGACY_INVOKE_PROOF_CONTEXT,
} from '../shell/src/dev-runtime/channel/authority'
import { createChannelGateway, type BridgeResult } from '../shell/src/dev-runtime/channel/server'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

test('guest canary refuses dev.files.openExternal on the authenticated Dev Runtime channel', async () => {
  let providerCalls = 0
  let gateway!: ReturnType<typeof createChannelGateway>
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, bunServer) =>
      gateway.handle(request, (req, data) => bunServer.upgrade(req, { data })),
    websocket: {
      open: (socket) => gateway.websockets.open(socket),
      message: (socket, message) => gateway.websockets.message(socket, message),
      close: (socket) => gateway.websockets.close(socket),
    },
  })
  const origin = `http://127.0.0.1:${server.port}`
  const shellHost = `127.0.0.1:${server.port}`
  const refuseGuestCanaryCommand = (command: unknown) => {
    if (!acceptanceDevCommandAllowed(command)) {
      throw new Error('Dev Runtime unavailable in installed acceptance')
    }
  }
  const authority = createChannelAuthority({
    shellHost,
    shellOrigin: origin,
    assertCommandAllowed: refuseGuestCanaryCommand,
    authorizeCommand: refuseGuestCanaryCommand,
  })
  gateway = createChannelGateway({
    authority,
    shellOrigin: origin,
    invoke: (): BridgeResult => ({ ok: false, error: 'unexpected legacy invoke' }),
  })
  authority.registerCommandProvider('dev.files.openExternal', () => {
    providerCalls++
    return { opened: true }
  })

  try {
    const handshakeResponse = await fetch(`${origin}/__adea/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: randomUUID(),
        bootstrap: gateway.bootstrapToken(),
        supportedProtocolVersions: ['1'],
        nonce: Buffer.from(randomUUID()).toString('base64url'),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }),
    })
    const handshake = (await handshakeResponse.json()) as {
      ok: boolean
      channelId: string
      clientCredentialId: string
      clientSecret: string
    }
    expect(handshakeResponse.status).toBe(200)
    expect(handshake.ok).toBe(true)

    const command: DevCommand = {
      schemaVersion: 1,
      operation: 'dev.files.openExternal',
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: ['dev.files.read'],
      resource: { kind: 'workspace_root', id: 'worktree-canary', generation: 1 },
      body: {
        worktreeId: 'worktree-canary',
        path: {
          worktreeId: 'worktree-canary',
          rootIdentity: { mtimeNs: '1', size: '1' },
          relativePath: 'README.md',
        },
        expectedIdentity: { mtimeNs: '1', size: '1' },
      },
    }
    const innerProof = createHmac('sha256', Buffer.from(handshake.clientSecret, 'base64url'))
      .update(
        devCommandProofMessage({
          channelId: handshake.channelId,
          clientCredentialId: handshake.clientCredentialId,
          command,
        })
      )
      .digest('base64url')
    const body = JSON.stringify({
      cmd: 'dev.runtime.execute.v1',
      args: { command, proof: innerProof },
    })
    const timestamp = String(Date.now())
    const nonce = Buffer.from(randomUUID()).toString('base64url')
    const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    const outerProof = createHmac('sha256', Buffer.from(handshake.clientSecret, 'base64url'))
      .update(
        [
          LEGACY_INVOKE_PROOF_CONTEXT,
          handshake.channelId,
          handshake.clientCredentialId,
          nonce,
          timestamp,
          bodySha256,
        ].join('\u001f')
      )
      .digest('base64url')
    const response = await fetch(`${origin}/__adea/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-adea-channel': handshake.channelId,
        'x-adea-credential': handshake.clientCredentialId,
        'x-adea-nonce': nonce,
        'x-adea-timestamp': timestamp,
        'x-adea-proof': outerProof,
        origin,
      },
      body,
    })
    const reply = (await response.json()) as {
      operation: string
      ok: boolean
      error?: { code: string; message: string }
    }

    expect(response.status).toBe(200)
    expect(reply).toMatchObject({
      operation: 'dev.files.openExternal',
      ok: false,
      error: {
        code: 'channel_unauthenticated',
        message: 'Dev Runtime unavailable in installed acceptance',
      },
    })
    expect(providerCalls).toBe(0)
  } finally {
    server.stop(true)
  }
})
