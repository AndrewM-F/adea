import type {
  ArtifactReferenceEvidence,
  ArtifactReferenceGrant,
  ArtifactReferenceGrantState,
  ArtifactReferencePublicationDecision,
  ArtifactReferenceRetrievalDecision,
  ArtifactReferenceTarget,
  UserPrincipalRef,
} from '@adea-ai/types'
import { isArtifactReferenceTarget } from '@adea-ai/types'

import type { ArtifactReferenceGrantPresentation } from './artifact-reference-grants'
import {
  authorizeArtifactReferencePublication,
  authorizeArtifactReferenceRetrieval,
} from './artifact-reference-decisions'
import type { AgentHqDatabase } from './connection'

/** The presented grant's revocation marker; the policy only tests non-null. */
const REVOKED_AT = '1970-01-01T00:00:00.000Z'

/**
 * Trusted wall clock. Sampled at the authorization decision — after every
 * evidence and registration read — so a grant that expires while those reads
 * are in flight is evaluated against the decision time, never a stale entry
 * time. Tests inject a deterministic clock.
 */
const retrievalDenied: ArtifactReferenceServiceResult<ArtifactReferenceRetrievalDecision> = {
  decision: { action: 'deny', ok: false, reason: 'audience_not_authorized', stage: 'retrieval' },
  evidence: null,
}

function presentedGrant(
  state: ArtifactReferenceGrantState,
  target: ArtifactReferenceTarget
): ArtifactReferenceGrant {
  return {
    artifactId: state.artifactId,
    audienceWorkspaceId: target.audienceWorkspaceId,
    checksumSha256: state.checksumSha256,
    expiresAt: state.expiresAt,
    grantId: state.grantId,
    revokedAt: state.revoked ? REVOKED_AT : null,
    revision: state.revision,
    sourceWorkspaceId: state.sourceWorkspaceId,
    version: state.version,
  }
}

/**
 * The presented grant when the store holds no current registration. The
 * fields are bound to the requested target so the policy reports the precise
 * `grant_not_registered` refusal instead of treating the request as a
 * malformed grant.
 */
function unregisteredGrant(
  presentation: ArtifactReferenceGrantPresentation,
  target: ArtifactReferenceTarget
): ArtifactReferenceGrant {
  return {
    artifactId: target.artifactId,
    audienceWorkspaceId: target.audienceWorkspaceId,
    checksumSha256: target.checksumSha256,
    expiresAt: null,
    grantId: presentation.grantId,
    revokedAt: null,
    revision: presentation.revision,
    sourceWorkspaceId: target.sourceWorkspaceId,
    version: target.version,
  }
}

export type ArtifactReferenceServiceResult<Decision> = Readonly<{
  decision: Decision
  evidence: ArtifactReferenceEvidence | null
}>

/**
 * Publication wiring for the durable grant store. The caller presents the
 * exact target and the grant identity only; current artifact evidence is read
 * by identity and the current registration from the store, so a URL, locator
 * or artifact id alone never participates in the decision.
 */
export async function publishArtifactReferenceWithReaders(
  database: AgentHqDatabase,
  request: Readonly<{
    target: ArtifactReferenceTarget
    grant: ArtifactReferenceGrantPresentation
  }>,
  principal: UserPrincipalRef,
  clock: () => string,
  readers: Readonly<{
    grant: (
      database: AgentHqDatabase,
      presentation: ArtifactReferenceGrantPresentation
    ) => Promise<ArtifactReferenceGrantState | null>
    evidence: (
      database: AgentHqDatabase,
      workspaceId: string,
      artifactId: string,
      principal: UserPrincipalRef
    ) => Promise<ArtifactReferenceEvidence | null>
  }>
): Promise<ArtifactReferenceServiceResult<ArtifactReferencePublicationDecision>> {
  const { target, grant } = request
  // Publication evidence is read through the caller's own source-workspace
  // access (`getArtifactForUser` project visibility included): a member
  // without visibility into the artifact's project cannot publish it, and a
  // locator or URL never participates in the decision.
  const evidence = isArtifactReferenceTarget(target)
    ? await readers.evidence(database, target.sourceWorkspaceId, target.artifactId, principal)
    : null
  const state = await readers.grant(database, grant)
  // Sampled after the reads: the decision time is the current time, not the
  // time the call started.
  const now = clock()
  return {
    decision: authorizeArtifactReferencePublication({
      authority: { kind: 'workspace_grant' },
      evidence,
      grant: state ? presentedGrant(state, target) : unregisteredGrant(grant, target),
      grantState: state,
      now,
      target,
    }),
    evidence,
  }
}

/**
 * Retrieval wiring for the durable grant store. Everything is re-read at
 * decision time: evidence by identity, the current registration from the
 * store, and the requesting workspace checked against the registered
 * audience — a revoked or superseded grant is denied rather than delivered.
 */
export async function retrieveArtifactReferenceWithReaders(
  database: AgentHqDatabase,
  request: Readonly<{
    target: ArtifactReferenceTarget
    grant: ArtifactReferenceGrantPresentation
    requestingWorkspaceId: string
  }>,
  clock: () => string,
  readers: Readonly<{
    grant: (
      database: AgentHqDatabase,
      presentation: ArtifactReferenceGrantPresentation
    ) => Promise<ArtifactReferenceGrantState | null>
    evidence: (
      database: AgentHqDatabase,
      workspaceId: string,
      artifactId: string
    ) => Promise<ArtifactReferenceEvidence | null>
    lock?: () => Promise<void>
  }>
): Promise<ArtifactReferenceServiceResult<ArtifactReferenceRetrievalDecision>> {
  const { target, grant, requestingWorkspaceId } = request
  // A grant authorizes this audience to learn about this artifact, not an arbitrary
  // source identity. Check it before reading private evidence, and again afterward.
  const authorized = (state: ArtifactReferenceGrantState | null, now: string) => {
    const time = Date.parse(now)
    const expiry = state?.expiresAt === null ? null : Date.parse(state?.expiresAt ?? '')
    return Boolean(
      isArtifactReferenceTarget(target) &&
      target.sourceWorkspaceId !== target.audienceWorkspaceId &&
      requestingWorkspaceId === target.audienceWorkspaceId &&
      state &&
      state.grantId === grant.grantId &&
      state.revision === grant.revision &&
      !state.revoked &&
      state.sourceWorkspaceId === target.sourceWorkspaceId &&
      state.artifactId === target.artifactId &&
      state.audienceWorkspaceIds.includes(requestingWorkspaceId) &&
      Number.isFinite(time) &&
      (expiry === null || (Number.isFinite(expiry) && time < expiry))
    )
  }
  const initial = await readers.grant(database, grant)
  if (!authorized(initial, clock())) return retrievalDenied
  // The production reader holds artifact-then-grant locks until the transaction ends.
  // Recheck after waiting for them, before reading source evidence.
  if (readers.lock) {
    await readers.lock()
    if (!authorized(await readers.grant(database, grant), clock())) return retrievalDenied
  }
  const evidence = await readers.evidence(database, target.sourceWorkspaceId, target.artifactId)
  const state = await readers.grant(database, grant)
  // Sampled after the reads: the decision time is the current time, not the
  // time the call started.
  const now = clock()
  if (!authorized(state, now)) return retrievalDenied
  return {
    decision: authorizeArtifactReferenceRetrieval({
      authority: { kind: 'workspace_grant' },
      evidence,
      grant: state ? presentedGrant(state, target) : unregisteredGrant(grant, target),
      grantState: state,
      now,
      requestingWorkspaceId,
      target,
    }),
    evidence,
  }
}
