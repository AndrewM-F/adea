import {
  type RoamSpendingDependencies,
  roamSpendingProgram,
  RoamSpendingRefused,
} from './roam-spending-request'
import { onlyKeys, readLimitedJson } from './strict-json-body'

const BODY_MAX_BYTES = 1_024
const SCOPE = 'model-endpoint:approve-tool'
const WORDS = {
  400: 'invalid_request',
  404: 'workspace_spending_not_set_up',
  409: 'tool_approval_closed',
} as const

const record = (value: unknown) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** What the agents in the member's paid Roam chats want to do and wait for them to allow. */
export const roamToolApprovalsProgram = (
  request: Request,
  workspaceId: string,
  dependencies: RoamSpendingDependencies = {}
) =>
  roamSpendingProgram(
    request,
    workspaceId,
    dependencies,
    () => ({
      scope: SCOPE,
      operation: 'model-endpoint.list-tool-approvals',
      path: 'tool-approvals/list',
      parameters: {},
    }),
    (answer) => {
      const { approvals } = record(answer)
      if (!Array.isArray(approvals)) throw new RoamSpendingRefused({ status: 503 })
      return { approvals }
    },
    WORDS
  )

/** The member's answer to one of them. Control Plane takes it only from the person it was put to. */
export const decideRoamToolApprovalProgram = (
  request: Request,
  workspaceId: string,
  dependencies: RoamSpendingDependencies = {}
) =>
  roamSpendingProgram(
    request,
    workspaceId,
    dependencies,
    async () => ({
      scope: SCOPE,
      operation: 'model-endpoint.decide-tool-approval',
      path: 'tool-approvals/decide',
      parameters: await decisionOf(request),
    }),
    () => ({ decided: true }),
    WORDS
  )

async function decisionOf(request: Request) {
  const body = record(await readLimitedJson(request, BODY_MAX_BYTES).catch(() => undefined))
  const { approvalId, decision } = body
  if (
    typeof approvalId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(approvalId) ||
    (decision !== 'approve' && decision !== 'deny') ||
    !onlyKeys(body, ['approvalId', 'decision'])
  )
    throw new RoamSpendingRefused({ status: 400 })
  return { approvalId, decision }
}
