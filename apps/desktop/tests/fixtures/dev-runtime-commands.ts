// Dev Runtime command plumbing the desktop suites share: build a command, run the channel
// handshake and sign commands over it, read replies, and gather persisted text for leak checks.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type Scope,
} from '../../../../packages/types/src/dev-runtime'
import type { createChannelAuthority } from '../../shell/src/dev-runtime/channel/authority'

/** A fresh, unexpired command carrying exactly the operation's registered capabilities. */
export function commandFor(
  operation: DevOperation,
  scope: Scope,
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
    scope,
    capabilities: [...devOperationDefinitions[operation].capabilities].toSorted(),
    body,
    ...overrides,
  } as DevCommand
}

export function okValue(reply: DevReply): Record<string, unknown> {
  if (!reply.ok) throw new Error(`expected ok reply: ${JSON.stringify(reply.error)}`)
  return reply.value as Record<string, unknown>
}

export function errorOf(reply: DevReply): { code: string; message: string } {
  if (reply.ok) throw new Error('expected error reply')
  return reply.error as { code: string; message: string }
}

/** Complete a trusted handshake and return an executor that signs each command for it. */
export function channelExecutor(authority: ReturnType<typeof createChannelAuthority>) {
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
  return (command: DevCommand) =>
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
}

/** Every regular file under `root`, as latin1 text, for asserting a secret never persisted. */
export function persistedTextOf(root: string): string {
  const chunks: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stats = statSync(path)
      if (stats.isDirectory()) walk(path)
      else if (stats.isFile()) chunks.push(readFileSync(path).toString('latin1'))
    }
  }
  walk(root)
  return chunks.join('\n')
}
