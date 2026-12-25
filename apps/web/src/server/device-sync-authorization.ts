import {
  isKeyringManager,
  relaySigningKeyId,
  AuthorizedSenderKeyringSchema,
  keyringHead,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  MAX_SYNC_BATCH,
  MAX_SYNC_ENTRY_BYTES,
  SyncAckRequestSchema,
  SyncAppendRequestSchema,
  SyncCheckpointRegisterRequestSchema,
  SyncDownloadRequestSchema,
  SyncEraseRequestSchema,
  SyncLogRequestSchema,
  SyncObjectRequestSchema,
  SyncUploadRequestSchema,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'
import { ControlApiOperations } from '@adea-ai/sdk'
import { Cause, Effect, Exit } from 'effect'
import { effectFailure, runEffectPromise, settledStep } from './effect/promise-boundary'

import type { ControlPlaneServiceScope } from './control-plane-credential'
import type { RelayPrimaryDevice } from './pi-device-relay-primary'
import { runtimeEnvironment } from './effect/runtime-config'

/**
 * Encrypted device sync (adea-ai/adea#1864). A device or session signs each request with its
 * relay signing key; the worker checks that signature against the workspace keyring a manager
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

/** `usage` and `checkpoint` take no parameters: their body is exactly `{}`. */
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
  // Log compaction (sync-compaction design 2.3). A Control Plane deployed before these routes
  // answers them as unknown; clients treat that as "no checkpoints yet" (see device-sync.ts).
  checkpoint: {
    operation: ControlApiOperations.readDeviceSyncCheckpoint.operation,
    controlPlanePath: ControlApiOperations.readDeviceSyncCheckpoint.path,
    kind: 'read',
    scope: 'device-sync:read',
    body: EMPTY,
  },
  register: {
    operation: ControlApiOperations.registerDeviceSyncCheckpoint.operation,
    controlPlanePath: ControlApiOperations.registerDeviceSyncCheckpoint.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncCheckpointRegisterRequestSchema,
  },
  ack: {
    operation: ControlApiOperations.acknowledgeDeviceSyncLog.operation,
    controlPlanePath: ControlApiOperations.acknowledgeDeviceSyncLog.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncAckRequestSchema,
  },
  // Deletes everything the workspace synced. Unknown to a Control Plane from before it.
  erase: {
    operation: ControlApiOperations.eraseDeviceSync.operation,
    controlPlanePath: ControlApiOperations.eraseDeviceSync.path,
    kind: 'command',
    scope: 'device-sync:write',
    body: SyncEraseRequestSchema,
  },
})

/**
 * Whether `log/read` names the verified caller as `readerKeyId`, so the Control Plane records it as
 * an active reader (sync-compaction design 2.3). A Control Plane deployed before compaction (CP
 * !84) parses the read strictly and refuses the field, which would fail every pull, so this stays
 * off until the deployment says so with `DEVICE_SYNC_READER_KEY_ID=enabled`. `log/checkpoint` and
 * `log/ack` always name the reader: only a Control Plane that has those routes receives them.
 */
export function syncReaderKeyIdOnLog(
  environment: Readonly<Record<string, string | undefined>> = runtimeEnvironment()
): boolean {
  return environment.DEVICE_SYNC_READER_KEY_ID?.trim() === 'enabled'
}

/** A full append batch of the largest sealed entries, with room for JSON framing. */
export const MAX_SYNC_REQUEST_BYTES = MAX_SYNC_BATCH * (MAX_SYNC_ENTRY_BYTES * 2) + 4_096

export type SyncRefusal = Readonly<{ status: number; code: string }>

/**
 * Checks one signed sync request and builds the Control Plane body it forwards. The route handler adds the sign-in, relay and Control Plane hops around it.
 */
export function authorizeSyncRequestEffect(input: {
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
  /** Name the caller as `readerKeyId` on `log/read` too (`syncReaderKeyIdOnLog`); off by default. */
  readonly readerKeyIdOnLog?: boolean
}): Effect.Effect<
  SyncRefusal | Readonly<{ author: AuthorizedSenderKey; payload: Record<string, unknown> }>
> {
  return Effect.gen(function* () {
    if (!input.primary || input.keyring === null || input.keyring === undefined)
      return { status: 409, code: 'SYNC_KEYRING_UNAVAILABLE' }
    const primary = input.primary
    const keyring = yield* Effect.gen(function* () {
      // Adea's stored keyring, verified against the one before when it was published, is checked
      // from its own head, so a compacted manager chain still verifies.
      const parsed = AuthorizedSenderKeyringSchema.parse(input.keyring)
      const head = yield* settledStep(() => keyringHead(parsed))
      const keyId = yield* settledStep(() =>
        relaySigningKeyId('device', primary.primarySigningPublicKey)
      )
      return yield* settledStep(() =>
        verifyAuthorizedSenderKeyring({
          keyring: parsed,
          head,
          workspaceId: input.workspaceId,
          pinned: {
            primaryDeviceId: primary.primaryDeviceId,
            keyId,
            publicKey: primary.primarySigningPublicKey,
          },
        })
      )
    }).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    if (!keyring) return { status: 409, code: 'SYNC_KEYRING_UNAVAILABLE' }
    const verification = yield* Effect.exit(
      settledStep(() =>
        verifySyncRequest({
          header: input.header,
          method: input.method,
          path: input.path,
          body: input.body,
          keyring,
          workspaceId: input.workspaceId,
          now: input.now,
        })
      )
    )
    if (Exit.isFailure(verification)) {
      if (Cause.hasInterrupts(verification.cause))
        return yield* Effect.failCause(verification.cause)
      const error = effectFailure(verification.cause)
      const code = error instanceof DeviceSyncError ? error.code : 'SYNC_SIGNATURE_INVALID'
      // A revoked key is known and refused for good (403); anything else may be fixed by signing
      // again (401), and a malformed header is a bad request (400).
      const status =
        code === 'SYNC_REQUEST_INVALID' ? 400 : code === 'SYNC_AUTHOR_REVOKED' ? 403 : 401
      return { status, code }
    }
    const author = verification.value
    // A member signs only for themselves: another member's key cannot ride this sign-in.
    if (author.principalId !== input.principalId)
      return { status: 403, code: 'SYNC_AUTHOR_MISMATCH' }
    let parsed: Record<string, unknown>
    try {
      parsed = input.action.body.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.body))
      ) as Record<string, unknown>
    } catch {
      return { status: 400, code: 'SYNC_REQUEST_INVALID' }
    }
    const operation = input.action.operation
    if (operation === ControlApiOperations.uploadDeviceSyncObject.operation)
      return { author, payload: { ...parsed, authorKeyId: author.senderKeyId } }
    const registers = operation === ControlApiOperations.registerDeviceSyncCheckpoint.operation
    if (registers || operation === ControlApiOperations.eraseDeviceSync.operation) {
      // Only a manager device writes checkpoints or deletes the copy; the Control Plane cannot check
      // that itself, since it does not hold the keyring. The keyring was verified along its chain
      // from the anchor above.
      if (!isKeyringManager(keyring, author.senderKeyId))
        return { status: 403, code: 'SYNC_AUTHOR_NOT_PRIMARY' }
      if (!registers) return { author, payload: parsed }
      return { author, payload: { ...parsed, authorKeyId: author.senderKeyId } }
    }
    if (
      operation === ControlApiOperations.readDeviceSyncCheckpoint.operation ||
      operation === ControlApiOperations.acknowledgeDeviceSyncLog.operation ||
      (input.readerKeyIdOnLog === true &&
        operation === ControlApiOperations.readDeviceSyncLog.operation)
    )
      return { author, payload: { ...parsed, readerKeyId: author.senderKeyId } }
    if (operation === ControlApiOperations.appendDeviceSyncLog.operation) {
      const entries = parsed.entries as ReadonlyArray<Readonly<{ authorKeyId: string }>>
      // The signer names itself as each entry's author; readers check the entry signature too.
      if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
        return { status: 403, code: 'SYNC_AUTHOR_MISMATCH' }
    }
    return { author, payload: parsed }
  })
}

export function authorizeSyncRequest(...args: Parameters<typeof authorizeSyncRequestEffect>) {
  return runEffectPromise(authorizeSyncRequestEffect(...args))
}
