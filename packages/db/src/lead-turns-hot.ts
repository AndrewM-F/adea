import {
  parseRequestedRoleModelSelections,
  type ModelSelectionReference,
  type RequestedRoleModelSelections,
} from './lead-model-selections'

/** Code-unit order comparison of two lead-turn audiences, without serializing either one. */
export function sameLeadAudience(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameSelectionReference(
  left: ModelSelectionReference | undefined,
  right: ModelSelectionReference | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.selectionRef === right.selectionRef && left.selectionRevision === right.selectionRevision
  )
}

/**
 * Whether a stored requested-model selection equals the already-parsed caller selection. The
 * stored column is still validated exactly as the shared canonical helper validates it; the
 * caller's selection was parsed at the boundary and is not parsed or serialized again.
 */
export function sameStoredRequestedModelSelections(
  stored: unknown,
  requested: RequestedRoleModelSelections | undefined
): boolean {
  const parsed = parseRequestedRoleModelSelections(stored ?? undefined)
  if (!parsed || !requested) return parsed === requested
  return (
    sameSelectionReference(parsed.lead, requested.lead) &&
    sameSelectionReference(parsed.child, requested.child)
  )
}
