import type { ArtifactSummary } from '@adea-ai/types'
import type { AttachmentKind, AttachmentStatus } from '@adea-ai/ui/components/ui/attachment'

const UNAVAILABLE_LABEL: Readonly<Record<ArtifactSummary['availability'], string | undefined>> = {
  available: undefined,
  failed: 'Failed',
  pending: 'Pending',
  quarantined: 'Quarantined',
  unavailable: 'Unavailable',
}

function attachmentKind(mediaType: string): AttachmentKind {
  if (mediaType.startsWith('image/')) return 'image'
  if (/(?:json|javascript|typescript|xml|x-sh)$/.test(mediaType)) return 'code'
  if (mediaType.startsWith('text/')) return 'text'
  if (/(?:zip|tar|gzip|x-7z-compressed|x-rar-compressed)$/.test(mediaType)) return 'archive'
  if (mediaType === 'application/pdf') return 'document'
  return 'other'
}

/**
 * The shared Attachment's props for an Artifact: its name, kind and size, and in
 * words why it cannot be opened when it is deleted, missing or not available.
 */
export function artifactAttachment(artifact: ArtifactSummary | undefined): Readonly<{
  kind: AttachmentKind
  name: string
  size?: number
  status: AttachmentStatus
  statusLabel?: string
}> {
  if (!artifact) return { kind: 'other', name: 'Unavailable Artifact', status: 'unavailable' }
  const statusLabel =
    artifact.deletionState === 'deleted' ? 'Deleted' : UNAVAILABLE_LABEL[artifact.availability]
  return {
    kind: attachmentKind(artifact.mediaType),
    name: artifact.filename,
    size: artifact.sizeBytes,
    status: statusLabel ? 'unavailable' : 'ready',
    statusLabel,
  }
}
