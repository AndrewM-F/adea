// Shared plumbing for the opt-in live Dev Runtime probes: command-line arguments, and a trusted
// channel whose every reply is re-decoded through the strict client decoders.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'

import {
  devCommandProofMessage,
  devOperationDecoders,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type Scope,
} from '../../../../packages/types/src/dev-runtime'
import type { createChannelAuthority } from '../../shell/src/dev-runtime/channel/authority'

export function argOf(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

/** Handshake once, then run each operation over the channel; a refusal or undecodable reply throws. */
export function liveRunner(authority: ReturnType<typeof createChannelAuthority>, scope: Scope) {
  const bootstrap = authority.issueLaunchBootstrap()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: randomUUID(),
      bootstrap,
      supportedProtocolVersions: ['1'],
      nonce: Buffer.from(randomBytes(16)).toString('base64url'),
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake refused')
  const secret = Buffer.from(handshake.clientSecret, 'base64url')

  return async function run<T>(operation: DevOperation, body: Record<string, unknown>): Promise<T> {
    const definition = devOperationDefinitions[operation]
    const idField = definition.resource?.idField
    const command: DevCommand = {
      schemaVersion: 1,
      operation,
      requestId: randomUUID(),
      nonce: Buffer.from(randomBytes(16)).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: [...definition.capabilities],
      ...(definition.resource
        ? {
            resource: { kind: definition.resource.kind, id: String(body[idField!]), generation: 0 },
          }
        : {}),
      body,
    }
    const proof = createHmac('sha256', secret)
      .update(
        devCommandProofMessage({
          channelId: handshake.channelId,
          clientCredentialId: handshake.clientCredentialId,
          command,
        }),
        'utf8'
      )
      .digest('base64url')
    const reply = (await authority.execute(
      {
        channelId: handshake.channelId,
        clientCredentialId: handshake.clientCredentialId,
        command,
        proof,
      },
      { trusted: true }
    )) as DevReply
    if (!reply.ok) throw new Error(`${operation}: ${reply.error.code}: ${reply.error.message}`)
    devOperationDecoders[operation].reply({
      schemaVersion: 1,
      operation,
      requestId: command.requestId,
      ok: true,
      value: reply.value,
      observedAt: new Date().toISOString(),
    })
    return reply.value as T
  }
}
