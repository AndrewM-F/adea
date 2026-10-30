import type { CurrentExecutionScopeGrant } from '@adea-ai/db'
import { canonicalJson, isRecord } from './control-plane-client'

export type ExecutionScopeReaderDependencies = Readonly<{
  verify(request: Request, workspaceId: string, principalId: string): Promise<boolean>
  read(
    input: Readonly<{
      controlPlaneWorkspaceId: string
      controlPlaneProjectId?: string
      callerUserId: string | null
    }>
  ): Promise<CurrentExecutionScopeGrant | null>
  now?: () => number
}>

/** How long the Control Plane may rely on one answer; every admission check reads again. */
const ANSWER_LIFETIME_MS = 60_000
const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/
const PROJECT = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/
const SERVICE = /^svc_[a-z][a-z0-9-]{0,59}$/
const USER = /^user:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i
const PLAN = /^pln_[0-9A-HJKMNP-TV-Z]{26}$/
const DIGEST = /^sha256:[a-f0-9]{64}$/

const unavailable = () =>
  Response.json(
    { code: 'EXECUTION_SCOPE_UNAVAILABLE' },
    { status: 404, headers: { 'cache-control': 'private, no-store' } }
  )
const keysAre = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).toSorted().join(',') === [...keys].toSorted().join(',')

/** Reads at most `limit` bytes before any authentication, then gives up. */
async function readBounded(request: Request, limit: number): Promise<string | null> {
  const reader = request.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      length += result.value.byteLength
      if (length > limit) {
        await reader.cancel()
        return null
      }
      chunks.push(result.value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}

async function readSelectors(request: Request) {
  const text = await readBounded(request, 4096)
  if (text === null) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (
    !isRecord(data) ||
    !keysAre(data, [
      'callerPrincipalId',
      'executionPlan',
      'executionScope',
      'principalId',
      'workspaceId',
    ])
  )
    return null
  const { workspaceId, principalId, callerPrincipalId, executionScope, executionPlan } = data
  if (
    typeof workspaceId !== 'string' ||
    !WORKSPACE.test(workspaceId) ||
    typeof principalId !== 'string' ||
    !SERVICE.test(principalId) ||
    typeof callerPrincipalId !== 'string' ||
    !isRecord(executionScope) ||
    executionScope.schemaVersion !== 1 ||
    !isRecord(executionPlan) ||
    !keysAre(executionPlan, ['contentDigest', 'executionPlanId', 'schemaVersion']) ||
    typeof executionPlan.executionPlanId !== 'string' ||
    !PLAN.test(executionPlan.executionPlanId) ||
    typeof executionPlan.contentDigest !== 'string' ||
    !DIGEST.test(executionPlan.contentDigest) ||
    (executionPlan.schemaVersion !== 1 && executionPlan.schemaVersion !== 2)
  )
    return null
  let projectId: string | undefined
  if (executionScope.kind === 'workspace' && keysAre(executionScope, ['kind', 'schemaVersion'])) {
    projectId = undefined
  } else if (
    executionScope.kind === 'project' &&
    keysAre(executionScope, ['kind', 'projectId', 'schemaVersion']) &&
    typeof executionScope.projectId === 'string' &&
    PROJECT.test(executionScope.projectId)
  ) {
    projectId = executionScope.projectId
  } else return null
  return {
    workspaceId,
    principalId,
    callerPrincipalId,
    projectId,
    executionScope,
    executionPlan,
  }
}

/**
 * Private Control Plane callback for its CurrentExecutionScopeAuthority. It discloses only current
 * membership and grant facts for the caller in one scope. The caller is a workspace user or the
 * authenticated Control Plane service itself; any other caller has no answer.
 */
export function createExecutionScopeReaderHandler(dependencies: ExecutionScopeReaderDependencies) {
  return async (request: Request): Promise<Response> => {
    try {
      if (request.method !== 'POST') return unavailable()
      const selectors = await readSelectors(request)
      if (
        !selectors ||
        !(await dependencies.verify(request, selectors.workspaceId, selectors.principalId))
      )
        return unavailable()
      const user = USER.exec(selectors.callerPrincipalId)
      const callerUserId = user
        ? user[1]!.toLowerCase()
        : selectors.callerPrincipalId === selectors.principalId
          ? null
          : undefined
      if (callerUserId === undefined) return unavailable()
      const grant = await dependencies.read({
        controlPlaneWorkspaceId: selectors.workspaceId,
        ...(selectors.projectId === undefined
          ? {}
          : { controlPlaneProjectId: selectors.projectId }),
        callerUserId,
      })
      if (!grant) return unavailable()
      // Verify again after the read, so a credential revoked meanwhile discloses nothing.
      if (!(await dependencies.verify(request, selectors.workspaceId, selectors.principalId)))
        return unavailable()
      const now = dependencies.now?.() ?? Date.now()
      return Response.json(
        JSON.parse(
          canonicalJson({
            workspaceId: selectors.workspaceId,
            executionScope: selectors.executionScope,
            callerPrincipalId: selectors.callerPrincipalId,
            executionPlan: selectors.executionPlan,
            principalActive: grant.principalActive,
            grantActive: grant.grantActive,
            allowedPrincipalIds: [selectors.callerPrincipalId],
            expiresAt: new Date(now + ANSWER_LIFETIME_MS).toISOString(),
            ...(grant.projectWorkspaceId === undefined
              ? {}
              : { projectWorkspaceId: grant.projectWorkspaceId }),
          })
        ),
        { headers: { 'cache-control': 'private, no-store' } }
      )
    } catch {
      return unavailable()
    }
  }
}
