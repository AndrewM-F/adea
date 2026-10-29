import type { UserPrincipalRef } from '@adea-ai/types'
import {
  readCurrentArtifactReferenceGrant,
  lockArtifactReferenceGrantsForRead,
  type ArtifactReferenceGrantPresentation,
} from './artifact-reference-grants'
import { readArtifactReferenceEvidence } from './artifact-reference-policy'
import { readArtifactReferenceEvidenceById } from './artifacts'
import type { AgentHqDatabase } from './connection'
import {
  publishArtifactReferenceWithReaders,
  retrieveArtifactReferenceWithReaders,
} from './artifact-reference-service-core'
import type { ArtifactReferenceTarget } from '@adea-ai/types'

export type { ArtifactReferenceServiceResult } from './artifact-reference-service-core'

const clock = () => new Date().toISOString()
type Request = Readonly<{
  target: ArtifactReferenceTarget
  grant: ArtifactReferenceGrantPresentation
}>

export function publishArtifactReference(
  database: AgentHqDatabase,
  request: Request,
  principal: UserPrincipalRef,
  now: () => string = clock
) {
  return publishArtifactReferenceWithReaders(database, request, principal, now, {
    grant: readCurrentArtifactReferenceGrant,
    evidence: readArtifactReferenceEvidence,
  })
}

export function retrieveArtifactReference(
  database: AgentHqDatabase,
  request: Request & Readonly<{ requestingWorkspaceId: string }>,
  now: () => string = clock,
  readers: Readonly<{
    grant: typeof readCurrentArtifactReferenceGrant
    evidence: typeof readArtifactReferenceEvidenceById
  }> = { grant: readCurrentArtifactReferenceGrant, evidence: readArtifactReferenceEvidenceById }
) {
  return database.transaction((transaction) =>
    retrieveArtifactReferenceWithReaders(database, request, now, {
      grant: (_database, grant) => readers.grant(transaction, grant),
      evidence: (_database, workspaceId, artifactId) =>
        readers.evidence(transaction, workspaceId, artifactId),
      lock: async () => {
        await lockArtifactReferenceGrantsForRead(transaction, [
          { artifactId: request.target.artifactId, grantId: request.grant.grantId },
        ])
      },
    })
  )
}
