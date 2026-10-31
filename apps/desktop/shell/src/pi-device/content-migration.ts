// The primary device's content migration: Adea still stores some message bodies as text, from
// before bodies were sealed. This device pages them, seals each one under the workspace content
// key for its own message, checks that the seal opens to the same text, and hands the seals back;
// Adea replaces each text with its seal and, once no text is left, answers 410 for good. Every
// request is signed with this device's signing key, which Adea checks against the primary
// device's. Nothing is kept on disk: a stopped run starts again from the first page, and a body
// sealed before it stopped is no longer pending. The pages cover every channel in the workspace,
// so their text exists here only in memory between the read and the seal: it is never shown,
// logged or returned, and every outcome is a bare status.
import { randomBytes, sign } from 'node:crypto'

import {
  importContentKey,
  openContent,
  sealContent,
  type ContentKey,
  type ContentSeal,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import {
  piRelayContentMigrationPath,
  piRelayPrimaryRequestSigningInput,
  PI_RELAY_PRIMARY_REQUEST_HEADERS,
  type PiRelaySealedBodyBatch,
  type PiRelaySealedBodyBatchResult,
  type PiRelayUnsealedBodyPage,
} from '../../../../../packages/types/src/pi-device-relay'

import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'
import { currentPrimaryContentKey } from './relay-content-keys'

export type ContentMigrationOutcome =
  /** Adea holds no body as text for this workspace any more. */
  | 'migrated'
  /** Every page was sealed, but bodies this device could not seal or read remain. */
  | 'incomplete'
  | 'not_primary'
  /** No content key version was published yet; the next reconcile tries again. */
  | 'no_key'
  | 'refused'
  | 'stopped'

/** A body sealed for its own message, as Adea stores it. */
type SealedBody = Readonly<{ workspaceId: string; messageId: string; field: 'body' }> & ContentSeal

/** The most seal text one batch carries, well under what Adea accepts. */
const BATCH_BYTES = 4 * 1024 * 1024
const BATCH_SEALS = 100

type MigrationInput = Readonly<{
  cloudOrigin: string
  shellOrigin: string
  session: DesktopSessionCredential
  /** The Adea workspace the routes name. */
  workspaceId: string
  pairing: PiDevicePairing
  identity: Pick<PiDeviceIdentity, 'contentKeySeed' | 'signingKey' | 'signingPublicKey'>
  /** The content-key state file (`contentKeyStatePath`). */
  contentKeyStatePath: string
  signal?: AbortSignal
  now?: () => Date
  fetchImpl?: typeof fetch
}>

/** Seals every body Adea still stores as text, when this machine is the primary device. */
export async function migratePrimaryContent(
  input: MigrationInput
): Promise<ContentMigrationOutcome> {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId !== pairing.relay.primaryDeviceId) return 'not_primary'
  if (identity.signingPublicKey !== pairing.relay.primarySigningPublicKey) return 'refused'
  const workspaceId = pairing.controlPlaneWorkspaceId
  const raw = currentPrimaryContentKey(identity, workspaceId, input.contentKeyStatePath)
  if (!raw) return 'no_key'
  const key = await importContentKey(raw.ckv, raw.raw)
  let after = 0
  for (;;) {
    if (input.signal?.aborted) return 'stopped'
    const listed = await signedRequest(input, 'GET', `?after=${after}`, '')
    if (listed === 'unreachable') return input.signal?.aborted ? 'stopped' : 'refused'
    if (listed.status === 410) return 'migrated'
    if (!listed.ok) return 'refused'
    let page: PiRelayUnsealedBodyPage
    try {
      page = (await listed.json()) as PiRelayUnsealedBodyPage
    } catch {
      return 'refused'
    }
    if (!Array.isArray(page.bodies)) return 'refused'
    const batches: Array<PiRelaySealedBodyBatch['seals'][number][]> = [[]]
    let bytes = 0
    for (const body of page.bodies) {
      const sealed = await sealBody(key, workspaceId, body)
      if (!sealed) continue
      const size = sealed.ciphertext.length
      if (batches.at(-1)!.length === BATCH_SEALS || bytes + size > BATCH_BYTES) {
        batches.push([])
        bytes = 0
      }
      // The seal replaces only the version it was made from, so an edit made meanwhile stands.
      batches.at(-1)!.push({ version: body.version, sealed })
      bytes += size
    }
    for (const seals of batches.filter((batch) => batch.length > 0)) {
      if (input.signal?.aborted) return 'stopped'
      const batch: PiRelaySealedBodyBatch = { seals }
      const posted = await signedRequest(input, 'POST', '', JSON.stringify(batch))
      if (posted === 'unreachable') return input.signal?.aborted ? 'stopped' : 'refused'
      if (posted.status === 410) return 'migrated'
      if (!posted.ok) return 'refused'
      const result = (await posted.json().catch(() => null)) as PiRelaySealedBodyBatchResult | null
      if (result?.migrated === true) return 'migrated'
    }
    if (!Number.isSafeInteger(page.nextAfterSequence)) return 'incomplete'
    after = page.nextAfterSequence as number
  }
}

/**
 * The body's seal for its own message, but only once it opens back to the same text: a seal that
 * did not would replace the only copy of the body. Undefined for a body this device cannot seal,
 * such as one past the largest sealed size; it stays as it is.
 */
async function sealBody(
  key: ContentKey,
  workspaceId: string,
  body: PiRelayUnsealedBodyPage['bodies'][number]
): Promise<SealedBody | undefined> {
  if (
    typeof body?.id !== 'string' ||
    typeof body.bodyText !== 'string' ||
    !Number.isSafeInteger(body.version)
  )
    return undefined
  const binding = { workspaceId, messageId: body.id, field: 'body' as const }
  try {
    const sealed = await sealContent(key, binding, body.bodyText)
    if ((await openContent(key, binding, sealed)) !== body.bodyText) return undefined
    return { ...binding, ...sealed }
  } catch {
    return undefined
  }
}

/** One request to the migration path, signed by this device over the whole request. */
async function signedRequest(
  input: MigrationInput,
  method: 'GET' | 'POST',
  query: string,
  body: string
): Promise<Response | 'unreachable'> {
  const pathWithQuery = `${piRelayContentMigrationPath(input.workspaceId)}${query}`
  const timestamp = (input.now?.() ?? new Date()).toISOString()
  const nonce = randomBytes(24).toString('base64url')
  const deviceId = input.pairing.relay.primaryDeviceId
  const signed = await piRelayPrimaryRequestSigningInput({
    method,
    pathWithQuery,
    deviceId,
    timestamp,
    nonce,
    body,
  })
  try {
    return await (input.fetchImpl ?? fetch)(`${input.cloudOrigin}${pathWithQuery}`, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-adea-client': 'desktop',
        origin: input.shellOrigin,
        authorization: `Desktop ${input.session.credential}`,
        'x-adea-desktop-session': input.session.sessionId,
        [PI_RELAY_PRIMARY_REQUEST_HEADERS.device]: deviceId,
        [PI_RELAY_PRIMARY_REQUEST_HEADERS.timestamp]: timestamp,
        [PI_RELAY_PRIMARY_REQUEST_HEADERS.nonce]: nonce,
        [PI_RELAY_PRIMARY_REQUEST_HEADERS.signature]: sign(
          null,
          signed,
          input.identity.signingKey
        ).toString('base64url'),
      },
      ...(method === 'POST' ? { body } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch {
    return 'unreachable'
  }
}
