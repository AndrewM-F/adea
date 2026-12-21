// RuntimeNode registration, pairing, proofs, rotation, and revocation.
//
// Adea owns the record; the node owns the private keys. Everything here
// stores or reads *public* material and pairing state, and every state change
// that a node performs is proven by a signature over a single-use challenge.

import { createHash } from 'node:crypto'

import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { mintControlPlaneIdentifier } from './control-plane-identifiers'
import { appendWorkspaceEvent } from './transactions'
import { runtimeNodeChallenges, runtimeNodeKeys, runtimeNodes, workspaces } from './schema'
import type { JsonObject } from './schema'
import { inTransaction } from './transactions'

export type RuntimeNodeKindValue = 'local_device'
type RuntimeNodeKeyRoleValue = 'signing' | 'command_encryption'
type RuntimeNodeKeyAlgorithmValue = 'ed25519' | 'x25519'
export type RuntimeNodeChallengePurposeValue = 'pair' | 'rotate' | 'proof'

export const PAIRING_CHALLENGE_LIFETIME_MS = 10 * 60 * 1_000
export const PROOF_CHALLENGE_LIFETIME_MS = 2 * 60 * 1_000
/** A node whose last proof is older than this reads as stale rather than healthy. */
export const RUNTIME_NODE_STALE_AFTER_MS = 5 * 60 * 1_000
/** A host id: the SHA-256 hex digest a node computes from its OS machine id and the workspace. */
export const RUNTIME_NODE_HOST_ID = /^[0-9a-f]{64}$/

export class RuntimeNodeError extends Error {
  constructor(
    readonly code:
      | 'challenge_expired'
      | 'challenge_used'
      | 'conflict'
      | 'invalid'
      | 'key_mismatch'
      | 'not_found'
      | 'revoked'
      | 'unauthorized',
    message: string
  ) {
    super(message)
    this.name = 'RuntimeNodeError'
  }
}

/** The product read model. Public material only: no private keys, no endpoints. */
export type RuntimeNodeView = Readonly<{
  controlPlaneRuntimeNodeRefId: string
  displayName: string
  /** When the person forgot this node: it stays revoked and leaves the machine list. */
  forgottenAt: string | null
  health: 'healthy' | 'stale' | 'unknown'
  id: string
  keys: ReadonlyArray<
    Readonly<{
      algorithm: RuntimeNodeKeyAlgorithmValue
      fingerprint: string
      keyId: string
      keyVersion: number
      publicKey: string
      retiredAt: string | null
      role: RuntimeNodeKeyRoleValue
      verifiedAt: string | null
    }>
  >
  kind: RuntimeNodeKindValue
  lastProofAt: string | null
  lastSeenAt: string | null
  pairedAt: string
  pairingState: 'paired' | 'revoked'
  platform: string
  revocationReason: string | null
  revokedAt: string | null
  softwareVersion: string
  trustMetadata: JsonObject
}>

export type RuntimeNodeKeyInput = Readonly<{
  algorithm: RuntimeNodeKeyAlgorithmValue
  publicKey: string
  role: RuntimeNodeKeyRoleValue
}>

/** Every failure a rotated, revoked, or foreign node hits is reported identically. */
async function requireNode(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  runtimeNodeId: string,
  lockForMutation = false
) {
  const query = database
    .select()
    .from(runtimeNodes)
    .where(and(eq(runtimeNodes.id, runtimeNodeId), eq(runtimeNodes.workspaceId, workspaceId)))
  const [node] = await (lockForMutation ? query.for('update') : query)
  if (!node) throw new RuntimeNodeError('not_found', 'Runtime node unavailable')
  return node
}

function assertKeyRoleMatchesAlgorithm(
  role: RuntimeNodeKeyRoleValue,
  algorithm: RuntimeNodeKeyAlgorithmValue
): void {
  const expected = role === 'signing' ? 'ed25519' : 'x25519'
  if (algorithm !== expected) {
    throw new RuntimeNodeError(
      'key_mismatch',
      `A ${role} key must be ${expected}; refusing to register ${algorithm}`
    )
  }
}

/**
 * Open a short-lived, single-use challenge for one purpose. The nonce is what
 * the node signs; binding it to a purpose, kind, workspace, and node is what
 * stops a captured signature from being replayed somewhere else.
 */
export async function createRuntimeNodeChallenge(
  database: AgentHqDatabase,
  input: Readonly<{
    createdByUserId: string
    kind: RuntimeNodeKindValue
    nonce: string
    purpose: RuntimeNodeChallengePurposeValue
    runtimeNodeId?: string | null
    workspaceId: string
  }>
): Promise<Readonly<{ challengeId: string; expiresAt: Date; nonce: string }>> {
  const lifetime =
    input.purpose === 'pair' ? PAIRING_CHALLENGE_LIFETIME_MS : PROOF_CHALLENGE_LIFETIME_MS
  const expiresAt = new Date(Date.now() + lifetime)
  const [challenge] = await database
    .insert(runtimeNodeChallenges)
    .values({
      createdByUserId: input.createdByUserId,
      expiresAt,
      kind: input.kind,
      nonce: input.nonce,
      purpose: input.purpose,
      runtimeNodeId: input.runtimeNodeId ?? null,
      workspaceId: input.workspaceId,
    })
    .returning({ expiresAt: runtimeNodeChallenges.expiresAt, id: runtimeNodeChallenges.id })
  if (!challenge) throw new RuntimeNodeError('invalid', 'Challenge could not be created')
  return { challengeId: challenge.id, expiresAt: challenge.expiresAt, nonce: input.nonce }
}

/**
 * Consume a challenge exactly once, inside a transaction. A second consumption,
 * an expired challenge, or a mismatched purpose/kind/node is refused with names
 * the caller can act on.
 */
async function consumeRuntimeNodeChallenge(
  transaction: AgentHqTransaction,
  input: Readonly<{
    challengeId: string
    kind: RuntimeNodeKindValue
    purpose: RuntimeNodeChallengePurposeValue
    runtimeNodeId?: string | null
    workspaceId: string
  }>
) {
  const [challenge] = await transaction
    .select()
    .from(runtimeNodeChallenges)
    .where(
      and(
        eq(runtimeNodeChallenges.id, input.challengeId),
        eq(runtimeNodeChallenges.workspaceId, input.workspaceId)
      )
    )
  if (!challenge) throw new RuntimeNodeError('not_found', 'Pairing challenge unavailable')
  if (challenge.consumedAt) throw new RuntimeNodeError('challenge_used', 'Challenge already used')
  if (challenge.purpose !== input.purpose || challenge.kind !== input.kind) {
    throw new RuntimeNodeError('invalid', 'Challenge does not match this request')
  }
  if ((challenge.runtimeNodeId ?? null) !== (input.runtimeNodeId ?? null)) {
    throw new RuntimeNodeError('invalid', 'Challenge does not match this runtime node')
  }
  if (challenge.expiresAt.getTime() <= Date.now()) {
    throw new RuntimeNodeError('challenge_expired', 'Challenge expired')
  }

  const [consumed] = await transaction
    .update(runtimeNodeChallenges)
    .set({ consumedAt: new Date() })
    .where(
      and(eq(runtimeNodeChallenges.id, challenge.id), isNull(runtimeNodeChallenges.consumedAt))
    )
    .returning({ id: runtimeNodeChallenges.id, nonce: runtimeNodeChallenges.nonce })
  if (!consumed) throw new RuntimeNodeError('challenge_used', 'Challenge already used')
  return consumed
}

/**
 * Register a node from a verified proof, or resume the node that already holds
 * this signing key. Resuming rather than duplicating is what makes a desktop
 * restart recover the same identity.
 */
export async function registerRuntimeNode(
  database: AgentHqDatabase,
  input: Readonly<{
    challengeId: string
    displayName: string
    /** The node's salted host id (see the column); absent from builds that predate it. */
    hostId?: string | null
    keys: readonly RuntimeNodeKeyInput[]
    kind: RuntimeNodeKindValue
    ownerUserId: string
    platform: string
    softwareVersion: string
    trustMetadata?: JsonObject
    workspaceId: string
  }>
): Promise<RuntimeNodeView> {
  for (const key of input.keys) assertKeyRoleMatchesAlgorithm(key.role, key.algorithm)
  const signing = input.keys.find((key) => key.role === 'signing')
  const encryption = input.keys.find((key) => key.role === 'command_encryption')
  if (!signing || !encryption) {
    throw new RuntimeNodeError(
      'invalid',
      'A runtime node registers both a signing key and a separate command-encryption key'
    )
  }
  if (signing.publicKey === encryption.publicKey) {
    throw new RuntimeNodeError('key_mismatch', 'Signing and encryption keys must be distinct')
  }
  const hostId = input.hostId ?? null
  if (hostId !== null && !RUNTIME_NODE_HOST_ID.test(hostId)) {
    throw new RuntimeNodeError('invalid', 'A host id is a lowercase SHA-256 hex digest')
  }

  return inTransaction(database, async (transaction) => {
    const challenge = await consumeRuntimeNodeChallenge(transaction, {
      challengeId: input.challengeId,
      kind: input.kind,
      purpose: 'pair',
      workspaceId: input.workspaceId,
    })

    const matching = await transaction
      .select({ node: runtimeNodes })
      .from(runtimeNodeKeys)
      .innerJoin(runtimeNodes, eq(runtimeNodeKeys.runtimeNodeId, runtimeNodes.id))
      .where(
        and(
          eq(runtimeNodes.workspaceId, input.workspaceId),
          eq(runtimeNodes.kind, input.kind),
          eq(runtimeNodeKeys.role, 'signing'),
          isNull(runtimeNodeKeys.retiredAt),
          eq(runtimeNodeKeys.fingerprint, fingerprintOf(signing.publicKey))
        )
      )
      .limit(1)
    const existing = matching[0]?.node

    if (existing) {
      if (existing.pairingState === 'revoked') {
        throw new RuntimeNodeError('revoked', 'Runtime node was revoked; pair it again')
      }
      const now = new Date()
      await transaction
        .update(runtimeNodes)
        .set({
          displayName: input.displayName,
          // A build that sends no host id keeps the one an earlier pairing recorded.
          ...(hostId !== null ? { hostId } : {}),
          lastProofAt: now,
          lastSeenAt: now,
          platform: input.platform,
          softwareVersion: input.softwareVersion,
          trustMetadata: input.trustMetadata ?? {},
          updatedAt: now,
        })
        .where(eq(runtimeNodes.id, existing.id))
      await upsertVerifiedKeys(transaction, existing.id, input.keys)
      await appendWorkspaceEvent(transaction, {
        eventType: 'runtime_node.proof_accepted',
        payload: {
          actorUserId: input.ownerUserId,
          challengeId: challenge.id,
          runtimeNodeId: existing.id,
        },
        workspaceId: input.workspaceId,
      })
      return readRuntimeNode(transaction, input.workspaceId, existing.id)
    }

    const now = new Date()
    const [node] = await transaction
      .insert(runtimeNodes)
      .values({
        controlPlaneRuntimeNodeRefId: mintControlPlaneIdentifier('rnr'),
        displayName: input.displayName,
        hostId,
        kind: input.kind,
        lastProofAt: now,
        lastSeenAt: now,
        ownerUserId: input.ownerUserId,
        pairedAt: now,
        platform: input.platform,
        softwareVersion: input.softwareVersion,
        trustMetadata: input.trustMetadata ?? {},
        workspaceId: input.workspaceId,
      })
      .returning({ id: runtimeNodes.id })
    if (!node) throw new RuntimeNodeError('invalid', 'Runtime node could not be registered')

    await upsertVerifiedKeys(transaction, node.id, input.keys)
    await appendWorkspaceEvent(transaction, {
      eventType: 'runtime_node.paired',
      payload: {
        actorUserId: input.ownerUserId,
        challengeId: challenge.id,
        kind: input.kind,
        runtimeNodeId: node.id,
        signingKeyFingerprint: fingerprintOf(signing.publicKey),
      },
      workspaceId: input.workspaceId,
    })
    return readRuntimeNode(transaction, input.workspaceId, node.id)
  })
}

/**
 * Record the keys a node proved possession of. A key always arrives verified:
 * the caller has already checked a signature made with it.
 */
async function upsertVerifiedKeys(
  transaction: AgentHqTransaction,
  runtimeNodeId: string,
  keys: readonly RuntimeNodeKeyInput[]
): Promise<void> {
  for (const key of keys) {
    assertKeyRoleMatchesAlgorithm(key.role, key.algorithm)
    const fingerprint = fingerprintOf(key.publicKey)
    const [current] = await transaction
      .select({
        fingerprint: runtimeNodeKeys.fingerprint,
        id: runtimeNodeKeys.id,
        keyVersion: runtimeNodeKeys.keyVersion,
      })
      .from(runtimeNodeKeys)
      .where(
        and(
          eq(runtimeNodeKeys.runtimeNodeId, runtimeNodeId),
          eq(runtimeNodeKeys.role, key.role),
          isNull(runtimeNodeKeys.retiredAt)
        )
      )
      .orderBy(desc(runtimeNodeKeys.keyVersion))
      .limit(1)

    if (current?.fingerprint === fingerprint) {
      await transaction
        .update(runtimeNodeKeys)
        .set({ verifiedAt: new Date() })
        .where(eq(runtimeNodeKeys.id, current.id))
      continue
    }

    await transaction.insert(runtimeNodeKeys).values({
      algorithm: key.algorithm,
      fingerprint,
      keyVersion: (current?.keyVersion ?? 0) + 1,
      publicKey: key.publicKey,
      role: key.role,
      runtimeNodeId,
      verifiedAt: new Date(),
    })
    if (current) {
      // The replacement is verified and stored before the previous key is
      // retired, so a proof can never race the wire format it depends on.
      await transaction
        .update(runtimeNodeKeys)
        .set({ retiredAt: new Date() })
        .where(eq(runtimeNodeKeys.id, current.id))
    }
  }
}

/** Fingerprint of raw public-key bytes: the node's stable public identity. */
export function fingerprintOf(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url')
}

/**
 * Rotate a node's keys from a verified proof made with the *new* key. The old
 * key is retired only after the new one is stored and verified, and the public
 * record of the retired key stays so queued remote-command envelopes that
 * reference its version remain auditable.
 */
export async function rotateRuntimeNodeKeys(
  database: AgentHqDatabase,
  input: Readonly<{
    challengeId: string
    keys: readonly RuntimeNodeKeyInput[]
    ownerUserId: string
    runtimeNodeId: string
    workspaceId: string
  }>
): Promise<RuntimeNodeView> {
  return inTransaction(database, async (transaction) => {
    const node = await requireNode(transaction, input.workspaceId, input.runtimeNodeId, true)
    if (node.pairingState === 'revoked') {
      throw new RuntimeNodeError('revoked', 'Runtime node is revoked')
    }
    await consumeRuntimeNodeChallenge(transaction, {
      challengeId: input.challengeId,
      kind: node.kind,
      purpose: 'rotate',
      runtimeNodeId: node.id,
      workspaceId: input.workspaceId,
    })
    await upsertVerifiedKeys(transaction, node.id, input.keys)
    const now = new Date()
    await transaction
      .update(runtimeNodes)
      .set({ lastProofAt: now, lastSeenAt: now, updatedAt: now })
      .where(eq(runtimeNodes.id, node.id))
    await appendWorkspaceEvent(transaction, {
      eventType: 'runtime_node.key_rotated',
      payload: {
        actorUserId: input.ownerUserId,
        keyFingerprints: input.keys.map((key) => fingerprintOf(key.publicKey)),
        runtimeNodeId: node.id,
      },
      workspaceId: input.workspaceId,
    })
    return readRuntimeNode(transaction, input.workspaceId, node.id)
  })
}

/** Record a signed liveness proof: the node is alive and still holds its key. */
export async function recordRuntimeNodeProof(
  database: AgentHqDatabase,
  input: Readonly<{
    challengeId: string
    runtimeNodeId: string
    workspaceId: string
  }>
): Promise<Readonly<{ lastProofAt: Date | null; runtimeNodeId: string }>> {
  return inTransaction(database, async (transaction) => {
    const node = await requireNode(transaction, input.workspaceId, input.runtimeNodeId, true)
    if (node.pairingState === 'revoked') {
      throw new RuntimeNodeError('revoked', 'Runtime node is revoked')
    }
    await consumeRuntimeNodeChallenge(transaction, {
      challengeId: input.challengeId,
      kind: node.kind,
      purpose: 'proof',
      runtimeNodeId: node.id,
      workspaceId: input.workspaceId,
    })
    const now = new Date()
    await transaction
      .update(runtimeNodes)
      .set({ lastProofAt: now, lastSeenAt: now, updatedAt: now })
      .where(eq(runtimeNodes.id, node.id))
    return { lastProofAt: now, runtimeNodeId: node.id }
  })
}

/**
 * Revoke a node. New remote commands and relay payloads stop being eligible
 * immediately; nothing about the node's own local data, the workspace's
 * synchronized history, or any member's membership changes — those are governed
 * elsewhere.
 */
export async function revokeRuntimeNode(
  database: AgentHqDatabase,
  input: Readonly<{
    actorUserId: string
    reason: string
    runtimeNodeId: string
    workspaceId: string
  }>
): Promise<RuntimeNodeView> {
  const reason = input.reason.trim().slice(0, 200)
  if (!reason) throw new RuntimeNodeError('invalid', 'A revocation reason is required')
  return inTransaction(database, async (transaction) => {
    const node = await requireNode(transaction, input.workspaceId, input.runtimeNodeId, true)
    if (node.pairingState === 'revoked') {
      throw new RuntimeNodeError('revoked', 'Runtime node is already revoked')
    }
    const now = new Date()
    await transaction
      .update(runtimeNodes)
      .set({ revokedAt: now, revocationReason: reason, pairingState: 'revoked', updatedAt: now })
      .where(eq(runtimeNodes.id, node.id))
    await appendWorkspaceEvent(transaction, {
      eventType: 'runtime_node.revoked',
      payload: { actorUserId: input.actorUserId, reason, runtimeNodeId: node.id },
      workspaceId: input.workspaceId,
    })
    return readRuntimeNode(transaction, input.workspaceId, node.id)
  })
}

/** Why forgetting a node that was still paired revoked it. */
export const RUNTIME_NODE_FORGET_REASON = 'Forgotten from Settings > Machines'

/**
 * Forget a node: it leaves the machine list for good. A node that is still paired is revoked first,
 * in the same transaction and with the same audit event as a revocation, so forgetting can never
 * leave a working key behind a hidden row. The row and its public keys are kept rather than
 * deleted: task history and retention receipts reference it, the relay keyring's anchor is proved
 * against it, and a kept revoked key can never pair again. Forgetting twice is refused.
 */
export async function forgetRuntimeNode(
  database: AgentHqDatabase,
  input: Readonly<{
    actorUserId: string
    runtimeNodeId: string
    workspaceId: string
  }>
): Promise<Readonly<{ node: RuntimeNodeView; revoked: boolean }>> {
  return inTransaction(database, async (transaction) => {
    const node = await requireNode(transaction, input.workspaceId, input.runtimeNodeId, true)
    if (node.forgottenAt) throw new RuntimeNodeError('not_found', 'Runtime node unavailable')
    const now = new Date()
    const revoked = node.pairingState !== 'revoked'
    await transaction
      .update(runtimeNodes)
      .set({
        forgottenAt: now,
        updatedAt: now,
        ...(revoked
          ? {
              pairingState: 'revoked' as const,
              revocationReason: RUNTIME_NODE_FORGET_REASON,
              revokedAt: now,
            }
          : {}),
      })
      .where(eq(runtimeNodes.id, node.id))
    if (revoked) {
      await appendWorkspaceEvent(transaction, {
        eventType: 'runtime_node.revoked',
        payload: {
          actorUserId: input.actorUserId,
          reason: RUNTIME_NODE_FORGET_REASON,
          runtimeNodeId: node.id,
        },
        workspaceId: input.workspaceId,
      })
    }
    await appendWorkspaceEvent(transaction, {
      eventType: 'runtime_node.forgotten',
      payload: { actorUserId: input.actorUserId, runtimeNodeId: node.id, revoked },
      workspaceId: input.workspaceId,
    })
    return { node: await readRuntimeNode(transaction, input.workspaceId, node.id), revoked }
  })
}

/**
 * The lock one workspace's host renames take before they check a name.
 *
 * It is a transaction-scoped advisory lock, so it is released when the transaction ends and it
 * blocks nothing but the renames of that one workspace. The key is derived from the workspace id
 * alone, so any other connection that wants to hold the same lock - a test that needs to observe a
 * rename waiting for it, for instance - computes the same key from the same expression.
 */
export function workspaceHostRenameLock(workspaceId: string) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 0))`
}

/**
 * Renames a registered host for this workspace.
 *
 * The name is a product label for a registration, not a change to the host's identity or
 * keys: the host keeps its own name, and this is the name people see in this workspace.
 * A revoked identity is not renamed. A name another host of this workspace already carries is
 * refused, because a shared name is how hosts get confused - but that is a refusal of the name
 * that is taken at that moment, not a promise that a workspace's names stay unique: registration
 * and resume set a name of their own, and a name can still be taken later by a host that
 * registers or resumes under it.
 */
export async function renameRuntimeNode(
  database: AgentHqDatabase,
  input: Readonly<{
    actorUserId: string
    displayName: string
    runtimeNodeId: string
    workspaceId: string
  }>
): Promise<RuntimeNodeView> {
  const displayName = input.displayName.trim()
  if (!displayName) throw new RuntimeNodeError('invalid', 'A host name is required')
  if (displayName.length > 120)
    throw new RuntimeNodeError('invalid', 'A host name may use 120 characters at most')
  for (const character of displayName) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f)
      throw new RuntimeNodeError('invalid', 'A host name may not contain control characters')
  }
  return inTransaction(database, async (transaction) => {
    // One lock for the renames of one workspace, taken before the name check. Two renames of two
    // different hosts to the same name would otherwise both read "no clash" and both commit,
    // leaving the workspace with two hosts called the same thing. The lock is held until the
    // transaction ends, so the check and the write are one step and the second rename sees the
    // first one's name.
    //
    // This makes concurrent renames atomic with each other, and it does it in one fixed order: the
    // lock is keyed by the workspace alone, so every rename of a workspace takes the same lock and
    // no two of them can wait for each other.
    //
    // It does not make a workspace's host names unique. Registration and resume set a name of their
    // own without taking this lock, so a name can still be taken later by a host that registers or
    // resumes under it, and the check below only refuses a name that another host carries at the
    // moment it runs.
    await transaction.execute(workspaceHostRenameLock(input.workspaceId))
    const node = await requireNode(transaction, input.workspaceId, input.runtimeNodeId, true)
    if (node.pairingState === 'revoked') {
      throw new RuntimeNodeError('revoked', 'A revoked host cannot be renamed')
    }
    const clash = await transaction
      .select({ id: runtimeNodes.id })
      .from(runtimeNodes)
      .where(
        and(
          eq(runtimeNodes.workspaceId, input.workspaceId),
          ne(runtimeNodes.id, node.id),
          // A forgotten node is no longer listed, so its old name is free again.
          isNull(runtimeNodes.forgottenAt),
          sql`lower(${runtimeNodes.displayName}) = ${displayName.toLowerCase()}`
        )
      )
    if (clash.length > 0) {
      throw new RuntimeNodeError(
        'conflict',
        'Another host in this workspace already uses that name'
      )
    }
    const now = new Date()
    await transaction
      .update(runtimeNodes)
      .set({ displayName, updatedAt: now })
      .where(eq(runtimeNodes.id, node.id))
    await appendWorkspaceEvent(transaction, {
      eventType: 'runtime_node.renamed',
      payload: {
        actorUserId: input.actorUserId,
        displayName,
        runtimeNodeId: node.id,
      },
      workspaceId: input.workspaceId,
    })
    return readRuntimeNode(transaction, input.workspaceId, node.id)
  })
}

type RuntimeNodeKeyRow = typeof runtimeNodeKeys.$inferSelect

/** Health and the wire shape, from a node row plus its keys. */
function runtimeNodeView(
  node: typeof runtimeNodes.$inferSelect,
  keys: readonly RuntimeNodeKeyRow[],
  now: number
): RuntimeNodeView {
  const lastProof = node.lastProofAt?.getTime() ?? 0
  const health =
    node.pairingState === 'revoked'
      ? 'unknown'
      : lastProof > 0 && now - lastProof <= RUNTIME_NODE_STALE_AFTER_MS
        ? 'healthy'
        : lastProof > 0
          ? 'stale'
          : 'unknown'

  return {
    controlPlaneRuntimeNodeRefId: node.controlPlaneRuntimeNodeRefId,
    displayName: node.displayName,
    forgottenAt: node.forgottenAt?.toISOString() ?? null,
    health,
    id: node.id,
    keys: keys.map((key) => ({
      algorithm: key.algorithm,
      fingerprint: key.fingerprint,
      keyId: key.id,
      keyVersion: key.keyVersion,
      publicKey: key.publicKey,
      retiredAt: key.retiredAt?.toISOString() ?? null,
      role: key.role,
      verifiedAt: key.verifiedAt?.toISOString() ?? null,
    })),
    kind: node.kind,
    lastProofAt: node.lastProofAt?.toISOString() ?? null,
    lastSeenAt: node.lastSeenAt?.toISOString() ?? null,
    pairedAt: node.pairedAt.toISOString(),
    pairingState: node.pairingState,
    platform: node.platform,
    revocationReason: node.revocationReason,
    revokedAt: node.revokedAt?.toISOString() ?? null,
    softwareVersion: node.softwareVersion,
    trustMetadata: node.trustMetadata,
  }
}

/** One node, or a refusal. Revoked nodes are readable but not usable. */
export async function readRuntimeNode(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  runtimeNodeId: string
): Promise<RuntimeNodeView> {
  const node = await requireNode(database, workspaceId, runtimeNodeId)
  const keys = await database
    .select()
    .from(runtimeNodeKeys)
    .where(eq(runtimeNodeKeys.runtimeNodeId, node.id))
    .orderBy(asc(runtimeNodeKeys.role), desc(runtimeNodeKeys.keyVersion))
  return runtimeNodeView(node, keys, Date.now())
}

/**
 * How a node was put with the other ways into the same machine: by the host id the nodes sent
 * (`host`), by the same owner, OS and name when an older pairing sent none (`name`, a guess the
 * product labels as one), or not at all (`single`).
 */
export type RuntimeNodeMachineMatch = 'host' | 'name' | 'single'

/** The machine a node belongs to: every node with the same key is one machine. */
export type RuntimeNodeMachine = Readonly<{ key: string; matchedBy: RuntimeNodeMachineMatch }>

export type RuntimeNodeListView = RuntimeNodeView & Readonly<{ machine: RuntimeNodeMachine }>

type RuntimeNodeMachineCandidate = Readonly<{
  id: string
  hostId: string | null
  ownerUserId: string
  displayName: string
  platform: string
  forgottenAt: Date | null
}>

/** Owner, OS family and name: what two pairings of one machine share when neither sent a host id. */
function runtimeNodeNameKey(node: RuntimeNodeMachineCandidate): string {
  const os = node.platform.split('-')[0] ?? node.platform
  return `${node.ownerUserId}\0${os}\0${node.displayName.trim().toLowerCase()}`
}

/**
 * Groups a workspace's nodes into machines. Nodes with the same host id are one machine. A node
 * without one (it paired before host ids) joins the one host-id machine with its owner, OS and name,
 * or else the other such nodes with that owner, OS and name; when two host-id machines share that
 * name it stays apart, because the guess would be ambiguous. Two different host ids never merge,
 * whatever they are called. Forgotten nodes stay apart. `nodes` is in pairing order, and a
 * machine's key is its first node's.
 */
export function runtimeNodeMachines(
  nodes: readonly RuntimeNodeMachineCandidate[]
): Map<string, RuntimeNodeMachine> {
  const machines = new Map<string, RuntimeNodeMachine>()
  const listed = nodes.filter((node) => node.forgottenAt === null)
  for (const node of nodes) {
    if (node.forgottenAt !== null) machines.set(node.id, { key: node.id, matchedBy: 'single' })
  }
  // Host-id machines, and the names each one goes by.
  const hostKeys = new Map<string, string>()
  const hostsByName = new Map<string, Set<string>>()
  for (const node of listed) {
    if (node.hostId === null) continue
    const key = hostKeys.get(node.hostId) ?? `host:${node.id}`
    hostKeys.set(node.hostId, key)
    machines.set(node.id, { key, matchedBy: 'host' })
    const name = runtimeNodeNameKey(node)
    hostsByName.set(name, (hostsByName.get(name) ?? new Set()).add(node.hostId))
  }
  const unhosted = new Map<string, string[]>()
  for (const node of listed) {
    if (node.hostId !== null) continue
    const name = runtimeNodeNameKey(node)
    const hosts = hostsByName.get(name)
    if (hosts?.size === 1) {
      const [hostId] = hosts
      machines.set(node.id, { key: hostKeys.get(hostId!)!, matchedBy: 'name' })
      continue
    }
    if (hosts && hosts.size > 1) {
      machines.set(node.id, { key: node.id, matchedBy: 'single' })
      continue
    }
    unhosted.set(name, [...(unhosted.get(name) ?? []), node.id])
  }
  for (const ids of unhosted.values()) {
    const key = `name:${ids[0]}`
    for (const id of ids) {
      machines.set(
        id,
        ids.length > 1 ? { key, matchedBy: 'name' } : { key: id, matchedBy: 'single' }
      )
    }
  }
  return machines
}

/**
 * Every node of the workspace, forgotten ones included (the relay keyring's anchor is proved
 * against them), each with the machine it belongs to. The product list leaves forgotten nodes out.
 * `withKeys: false` leaves each node's keys empty and skips their query: the machine picker's
 * polled read (`relay/machines`, adea#292) shows no key.
 */
export async function listRuntimeNodesForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  options: Readonly<{ withKeys?: boolean }> = {}
): Promise<RuntimeNodeListView[]> {
  // Two queries for the whole list. This used to select only ids and then
  // re-read each node and its keys, so it cost 2N+1 round trips to assemble a
  // list the caller already had every row for.
  const rows = await database
    .select()
    .from(runtimeNodes)
    .where(eq(runtimeNodes.workspaceId, workspaceId))
    .orderBy(asc(runtimeNodes.pairedAt))
  if (rows.length === 0) return []
  const keys =
    options.withKeys === false
      ? []
      : await listRuntimeNodeKeys(
          database,
          rows.map((row) => row.id)
        )
  const keysByNode = new Map<string, RuntimeNodeKeyRow[]>()
  for (const row of rows) keysByNode.set(row.id, [])
  for (const key of keys) keysByNode.get(key.runtimeNodeId)?.push(key)
  const now = Date.now()
  const machines = runtimeNodeMachines(rows)
  return rows.map((row) => ({
    ...runtimeNodeView(row, keysByNode.get(row.id) ?? [], now),
    machine: machines.get(row.id) ?? { key: row.id, matchedBy: 'single' },
  }))
}

function listRuntimeNodeKeys(database: AgentHqDatabase, nodeIds: readonly string[]) {
  return database
    .select()
    .from(runtimeNodeKeys)
    .where(inArray(runtimeNodeKeys.runtimeNodeId, [...nodeIds]))
    .orderBy(asc(runtimeNodeKeys.role), desc(runtimeNodeKeys.keyVersion))
}

/**
 * The eligibility gate every remote-command or relay path must pass: the node
 * exists in this workspace, is paired (not revoked), and carries a verified
 * signing key. Returns the signing key fingerprint so callers can audit it.
 */
export async function requireEligibleRuntimeNode(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  runtimeNodeId: string
): Promise<Readonly<{ id: string; kind: RuntimeNodeKindValue; signingKeyFingerprint: string }>> {
  const node = await requireNode(database, workspaceId, runtimeNodeId)
  if (node.pairingState !== 'paired') {
    throw new RuntimeNodeError('revoked', 'Runtime node is not eligible for commands')
  }
  const [signing] = await database
    .select({ fingerprint: runtimeNodeKeys.fingerprint })
    .from(runtimeNodeKeys)
    .where(
      and(
        eq(runtimeNodeKeys.runtimeNodeId, node.id),
        eq(runtimeNodeKeys.role, 'signing'),
        isNull(runtimeNodeKeys.retiredAt)
      )
    )
    .orderBy(desc(runtimeNodeKeys.keyVersion))
    .limit(1)
  if (!signing)
    throw new RuntimeNodeError('unauthorized', 'Runtime node has no verified signing key')
  return { id: node.id, kind: node.kind, signingKeyFingerprint: signing.fingerprint }
}

/**
 * What a node's signing key may authenticate as a Pi service caller: its machine's own reads of
 * the workspace it is paired to. Only a verified, unretired signing key of a paired, unrevoked node
 * answers; anything else is absent, so revoking a node or rotating its key ends its access at once.
 */
export async function readRuntimeNodeServiceTrust(
  database: AgentHqDatabase,
  keyId: string
): Promise<Readonly<{
  publicKey: string
  runtimeNodeRefId: string
  controlPlaneWorkspaceId: string
}> | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(keyId)) return null
  const [row] = await database
    .select({
      publicKey: runtimeNodeKeys.publicKey,
      runtimeNodeRefId: runtimeNodes.controlPlaneRuntimeNodeRefId,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
    })
    .from(runtimeNodeKeys)
    .innerJoin(runtimeNodes, eq(runtimeNodes.id, runtimeNodeKeys.runtimeNodeId))
    .innerJoin(workspaces, eq(workspaces.id, runtimeNodes.workspaceId))
    .where(
      and(
        eq(runtimeNodeKeys.id, keyId),
        eq(runtimeNodeKeys.role, 'signing'),
        eq(runtimeNodeKeys.algorithm, 'ed25519'),
        isNotNull(runtimeNodeKeys.verifiedAt),
        isNull(runtimeNodeKeys.retiredAt),
        eq(runtimeNodes.pairingState, 'paired'),
        isNull(runtimeNodes.revokedAt)
      )
    )
    .limit(1)
  return row ?? null
}

/** The challenge a node is answering, with the nonce it must have signed. */
export async function findRuntimeNodeChallenge(
  database: AgentHqDatabase,
  input: Readonly<{ challengeId: string; workspaceId: string }>
): Promise<Readonly<{ id: string; nonce: string }> | null> {
  const [challenge] = await database
    .select({ id: runtimeNodeChallenges.id, nonce: runtimeNodeChallenges.nonce })
    .from(runtimeNodeChallenges)
    .where(
      and(
        eq(runtimeNodeChallenges.id, input.challengeId),
        eq(runtimeNodeChallenges.workspaceId, input.workspaceId)
      )
    )
    .limit(1)
  return challenge ?? null
}

/**
 * The active signing key a node authenticates with. Proof verification reads it
 * so a node cannot present a key it never registered.
 */
export async function activeRuntimeNodeSigningKey(
  database: AgentHqDatabase,
  workspaceId: string,
  runtimeNodeId: string
): Promise<Readonly<{ fingerprint: string; publicKey: string }>> {
  const node = await requireNode(database, workspaceId, runtimeNodeId)
  if (node.pairingState !== 'paired') {
    throw new RuntimeNodeError('revoked', 'Runtime node is not eligible for commands')
  }
  // One read gives the fingerprint and the key it names, so a rotation between two reads cannot
  // pair one key version's fingerprint with another's public key.
  const [key] = await database
    .select({ fingerprint: runtimeNodeKeys.fingerprint, publicKey: runtimeNodeKeys.publicKey })
    .from(runtimeNodeKeys)
    .where(
      and(
        eq(runtimeNodeKeys.runtimeNodeId, node.id),
        eq(runtimeNodeKeys.role, 'signing'),
        isNull(runtimeNodeKeys.retiredAt)
      )
    )
    .orderBy(desc(runtimeNodeKeys.keyVersion))
    .limit(1)
  if (!key) throw new RuntimeNodeError('unauthorized', 'Runtime node has no verified signing key')
  return { fingerprint: key.fingerprint, publicKey: key.publicKey }
}

/** Retention: drop expired, unconsumed challenges. */
export async function pruneRuntimeNodeCredentials(
  database: AgentHqDatabase,
  limit = 200
): Promise<Readonly<{ challenges: number }>> {
  const now = new Date()
  const expiredChallenges = await database
    .select({ id: runtimeNodeChallenges.id })
    .from(runtimeNodeChallenges)
    .where(lt(runtimeNodeChallenges.expiresAt, now))
    .limit(limit)
  if (expiredChallenges.length > 0) {
    await database.delete(runtimeNodeChallenges).where(
      inArray(
        runtimeNodeChallenges.id,
        expiredChallenges.map((row) => row.id)
      )
    )
  }

  return { challenges: expiredChallenges.length }
}
