import { createHash } from 'node:crypto'

export type RetainedPublicationRefusal = Readonly<{
  code: 'PI_LEAD_PUBLICATION_REFUSED' | 'PI_CHILD_PUBLICATION_REFUSED'
  reasonCode: string
  refusalId: string
  refusedAt?: string
}>
const canonical = (value: Record<string, unknown>) =>
  `{${Object.keys(value)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`)
    .join(',')}}`
export function publicationRefusalBindingMatches(
  refusal: RetainedPublicationRefusal,
  binding: {
    workspaceId: string
    dispatchId: string
    preparationRef: string
    delegationId?: string
  }
) {
  if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(refusal.reasonCode)) return false
  const child = refusal.code === 'PI_CHILD_PUBLICATION_REFUSED'
  if (
    (!child && refusal.code !== 'PI_LEAD_PUBLICATION_REFUSED') ||
    child !== (binding.delegationId !== undefined)
  )
    return false
  if (
    binding.delegationId !== undefined &&
    !/^dlg_[0-9A-HJKMNP-TV-Z]{26}$/.test(binding.delegationId)
  )
    return false
  const query = {
    schemaVersion: 'pi-publication-refusal-query/v1',
    kind: child ? 'child' : 'lead',
    workspaceId: binding.workspaceId,
    principalId: 'svc_pi-relay',
    dispatchId: binding.dispatchId,
    preparationRef: binding.preparationRef,
    delegationId: binding.delegationId ?? null,
  }
  return (
    refusal.refusalId === `sha256:${createHash('sha256').update(canonical(query)).digest('hex')}`
  )
}
