import type { DevError, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_session_archive,
  devOperationMetadataFor_dev_session_delete,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
  type DevCommandBuildFields,
} from '../browser/command-core'
import type { DevRuntimeService } from '../platform'
import { retireLiveWorktreesRead } from '../worktree-list'

export type DevNavActionResult<T = undefined> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{
      ok: false
      message: string
      code?: string
      remediation?: DevError['remediation']
    }>

export type Execute = Pick<DevRuntimeService, 'execute'>

export async function run<T>(
  runtime: Execute,
  metadata: BoundDevOperationMetadata,
  fields: DevCommandBuildFields
): Promise<DevNavActionResult<T>> {
  try {
    const reply = await runtime.execute(buildDevCommandFromMetadata(metadata, fields))
    if (reply.ok) return { ok: true, value: reply.value as T }
    const { message, code, remediation } = reply.error
    return { ok: false, message, code, ...(remediation ? { remediation } : {}) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'The runtime refused.' }
  } finally {
    // What the action changed must be in the list its caller reads next.
    if (!metadata.operation.endsWith('.list')) retireLiveWorktreesRead(runtime, fields.scope)
  }
}

/** The part of a session the sidebar's session actions bind: its id at its generation. */
export type SessionRef = Readonly<{ id: string; generation?: number }>

export function sessionResource(session: SessionRef) {
  return { kind: 'runtime_session', id: session.id, generation: session.generation ?? 1 }
}

/**
 * Archive a session (`dev.session.archive`): it leaves the list and the host ends its terminals and
 * agents, so nothing keeps running out of reach. The archive shelf restores it with a new shell.
 */
export function archiveSession(
  runtime: Execute,
  scope: Scope,
  session: SessionRef
): Promise<DevNavActionResult<unknown>> {
  return run(runtime, devOperationMetadataFor_dev_session_archive, {
    scope,
    body: { runtimeSessionId: session.id, expectedGeneration: session.generation ?? 1 },
    resource: sessionResource(session),
  })
}

/**
 * Removes a session whose start failed (a sandbox that was never made, #336 Q15): archived, then
 * deleted, so no row is left behind. The host removes whatever the failed create left; when it
 * cannot prove that, the delete is refused and the session stays archived, never forgotten.
 */
export async function discardFailedSession(
  runtime: Execute,
  scope: Scope,
  session: SessionRef
): Promise<DevNavActionResult<'deleted' | 'archived'>> {
  const archived = await archiveSession(runtime, scope, session)
  if (!archived.ok) return archived
  const deleted = await run(runtime, devOperationMetadataFor_dev_session_delete, {
    scope,
    body: { runtimeSessionId: session.id, expectedGeneration: session.generation ?? 1 },
    resource: sessionResource(session),
  })
  return { ok: true, value: deleted.ok || deleted.code === 'not_found' ? 'deleted' : 'archived' }
}
