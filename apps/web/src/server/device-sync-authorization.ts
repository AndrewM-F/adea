import {
  relaySigningKeyId,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  MAX_SYNC_BATCH,
  MAX_SYNC_ENTRY_BYTES,
  SyncAppendRequestSchema,
  SyncDownloadRequestSchema,
  SyncLogRequestSchema,
  SyncObjectRequestSchema,
  SyncUploadRequestSchema,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'
import { ControlApiOperations } from '@adea-ai/sdk'

import type { ControlPlaneServiceScope } from './control-plane-credential'
import type { RelayPrimaryDevice } from './pi-device-relay-primary'

/**
 * Encrypted device sync (adea-ai/adea#1864). A device or session signs each request with its
 * relay signing key; the worker checks that signature against the workspace keyring the primary
 * device signed before it forwards anything to the Control API. Every body is routing metadata or
 * ciphertext: object ids, padded sizes and sealed log entries, never a name, a path or plaintext.
 *
 * No `server-only` marker, so Bun unit tests import this module directly.
 */

type Parser = Readonly<{ parse: (value: unknown) => unknown }>

export type SyncAction = Readonly<{
  operation: string
  controlPlanePath: string
  kind: 'command' | 'read'
  scope: ControlPlaneServiceScope
  body: Parser
}>

/** `usage` takes no parameters: its body is exactly `{}`. */
const EMPTY: Parser = {
  parse: (value: unknown) => {
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length > 0
    )
      throw new TypeError('Expected an empty object')
    return {}
  },
}

export const SYNC_ACTIONS: Readonly<Record<string, SyncAction>> = Object.freeze({
  uploads: {
    operation: ControlApiOperations.uploadDeviceSyncObject.operation,
    controlPlanePath: ControlApiOperations.uploadDeviceSyncObject.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncUploadRequestSchema,
  },
  commits: {
    operation: ControlApiOperations.commitDeviceSyncObject.operation,
    controlPlanePath: ControlApiOperations.commitDeviceSyncObject.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncObjectRequestSchema,
  },
  downloads: {
    operation: ControlApiOperations.downloadDeviceSyncObjects.operation,
    controlPlanePath: ControlApiOperations.downloadDeviceSyncObjects.path,
    kind: 'read',
    scope: 'device-sync:read',
    body: SyncDownloadRequestSchema,
  },
  releases: {
    operation: ControlApiOperations.releaseDeviceSyncObjects.operation,
    controlPlanePath: ControlApiOperations.releaseDeviceSyncObjects.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncDownloadRequestSchema,
  },
  append: {
    operation: ControlApiOperations.appendDeviceSyncLog.operation,
    controlPlanePath: ControlApiOperations.appendDeviceSyncLog.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncAppendRequestSchema,
  },
  log: {
    operation: ControlApiOperations.readDeviceSyncLog.operation,
    controlPlanePath: ControlApiOperations.readDeviceSyncLog.path,
    kind: 'read',
    scope: 'device-sync:read',
    body: SyncLogRequestSchema,
  },
  usage: {
    operation: ControlApiOperations.readDeviceSyncUsage.operation,
    controlPlanePath: ControlApiOperations.readDeviceSyncUsage.path,
    kind: 'read',
    scope: 'device-sync:read',
    body: EMPTY,
  },
})

/** A full append batch of the largest sealed entries, with room for JSON framing. */
export const MAX_SYNC_REQUEST_BYTES = MAX_SYNC_BATCH * (MAX_SYNC_ENTRY_BYTES * 2) + 4_096

export type SyncRefusal = Readonly<{ status: number; code: string }>

/**
 * Checks one signed sync request and builds the Control Plane body it forwards. The route handler adds the sign-in, relay and Control Plane hops around it.
 */
export async function authorizeSyncRequest(input: {
  readonly action: SyncAction
  readonly method: string
  readonly path: string
  readonly header: string | null
  readonly body: Uint8Array
  readonly keyring: unknown
  readonly primary: RelayPrimaryDevice | null
  readonly workspaceId: string
  readonly principalId: string
  readonly now: Date
}): Promise<
  SyncRefusal | Readonly<{ author: AuthorizedSenderKey; payload: Record<string, unknown> }>
> {
  if (!input.primary || input.keyring === null || input.keyring === undefined)
    return { status: 409, code: 'SYNC_KEYRING_UNAVAILABLE' }
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifyAuthorizedSenderKeyring({
      keyring: input.keyring,
      workspaceId: input.workspaceId,
      pinned: {
        primaryDeviceId: input.primary.primaryDeviceId,
        keyId: await relaySigningKeyId('device', input.primary.primarySigningPublicKey),
        publicKey: input.primary.primarySigningPublicKey,
      },
    })
  } catch {
    return { status: 409, code: 'SYNC_KEYRING_UNAVAILABLE' }
  }
  let author: AuthorizedSenderKey
  try {
    author = await verifySyncRequest({
      header: input.header,
      method: input.method,
      path: input.path,
      body: input.body,
      keyring,
      workspaceId: input.workspaceId,
      now: input.now,
    })
  } catch (error) {
    const code = error instanceof DeviceSyncError ? error.code : 'SYNC_SIGNATURE_INVALID'
    // A revoked key is known and refused for good (403); anything else may be fixed by signing
    // again (401), and a malformed header is a bad request (400).
    const status =
      code === 'SYNC_REQUEST_INVALID' ? 400 : code === 'SYNC_AUTHOR_REVOKED' ? 403 : 401
    return { status, code }
  }
  // A member signs only for themselves: another member's key cannot ride this sign-in.
  if (author.principalId !== input.principalId) return { status: 403, code: 'SYNC_AUTHOR_MISMATCH' }
  let parsed: Record<string, unknown>
  try {
    parsed = input.action.body.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.body))
    ) as Record<string, unknown>
  } catch {
    return { status: 400, code: 'SYNC_REQUEST_INVALID' }
  }
  if (input.action.operation === ControlApiOperations.uploadDeviceSyncObject.operation)
    return { author, payload: { ...parsed, authorKeyId: author.senderKeyId } }
  if (input.action.operation === ControlApiOperations.appendDeviceSyncLog.operation) {
    const entries = parsed.entries as ReadonlyArray<Readonly<{ authorKeyId: string }>>
    // The signer names itself as each entry's author; readers check the entry signature too.
    if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
      return { status: 403, code: 'SYNC_AUTHOR_MISMATCH' }
  }
  return { author, payload: parsed }
}
