// The runtime pin and dispatch binding a lead-turn integration test prepares an admitted turn
// with: fresh execution, attempt, selection and preparation identifiers for one intent.
import { eq } from 'drizzle-orm'

import type { DatabaseConnection } from '../../src/connection'
import { workspaces } from '../../src/schema'

/** A random 26-character Crockford-style identifier body. */
export function crockford() {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase()
}

export async function leadTurnRuntimePin(
  db: DatabaseConnection['db'],
  workspaceId: string,
  intentId: string
) {
  const execution = crockford()
  const [canonicalWorkspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
  const pin = {
    workspaceId: canonicalWorkspace!.controlPlaneWorkspaceId,
    intentId,
    executionId: `exe_${execution}`,
    attemptId: `att_${execution}`,
    selectionRef: `msel_${crypto.randomUUID().replaceAll('-', '')}`,
    selectionRevision: 1,
    preparationRef: `prep_${crypto.randomUUID().replaceAll('-', '')}`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }
  const binding = {
    intentId: pin.intentId,
    executionId: pin.executionId,
    attemptId: pin.attemptId,
    dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
    runtimeSessionId: `ses_${crockford()}`,
  }
  return { pin, binding }
}
