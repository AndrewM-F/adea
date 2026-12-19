import { ControlApiOperations } from '@adea-ai/sdk'
import type {
  ApiLeadTurnChild,
  ApiLeadTurnChildrenPage,
  ApiLeadTurnChildrenQuery,
} from '@adea-ai/api-client'

const contract = ControlApiOperations.getPiDurableLeadChildren
const cancelContract = ControlApiOperations.cancelPiDurableLeadChild
const pageSchema = contract.requestSchema.shape.parameters.omit({ dispatchId: true })

/** The published SDK owns paging and child schemas; no endpoint or schema fallback. */
export function leadTurnChildrenQuery(value: unknown): ApiLeadTurnChildrenQuery {
  return pageSchema.parse(value)
}

function invalidPage(): never {
  throw new Error('RUNTIME_RESPONSE_INVALID')
}

type SdkLeadChild = ReturnType<typeof contract.responseSchema.shape.data.parse>['children'][number]

/** A job's title, once the runtime's child observation carries one (CP `title`, 1-120 chars). */
function childTitle(child: SdkLeadChild): { title?: string } {
  const title: unknown = Reflect.get(child, 'title')
  return typeof title === 'string' && title.trim() && title.length <= 120
    ? { title: title.trim() }
    : {}
}

/** One child as Adea exposes it: allowlisted fields only, detached from the SDK object. */
export function projectLeadTurnChild(child: SdkLeadChild): ApiLeadTurnChild {
  return {
    delegationId: child.delegationId,
    childExecutionId: child.childExecutionId,
    ...(child.childAttemptId ? { childAttemptId: child.childAttemptId } : {}),
    ...(child.runtimeSessionId ? { runtimeSessionId: child.runtimeSessionId } : {}),
    role: child.role,
    ...childTitle(child),
    state: child.state,
    awaitingInput: child.awaitingInput,
    stopRequested: child.stopRequested,
    acceptedAt: child.acceptedAt,
    updatedAt: child.updatedAt,
    revision: child.revision,
    ...(child.outcome
      ? {
          outcome: {
            state: child.outcome.state,
            ...(child.outcome.resultRef ? { resultRef: child.outcome.resultRef } : {}),
            ...(child.outcome.failureCode ? { failureCode: child.outcome.failureCode } : {}),
            publication: {
              status: child.outcome.publication.status,
              ...(child.outcome.publication.resolution
                ? { resolution: child.outcome.publication.resolution }
                : {}),
            },
          },
        }
      : {}),
  }
}

function checkChild(child: SdkLeadChild) {
  const terminal =
    child.state === 'completed' || child.state === 'failed' || child.state === 'cancelled'
  if (
    child.awaitingInput !== (child.state === 'awaiting_input') ||
    (terminal ? child.outcome?.state !== child.state : child.outcome !== undefined) ||
    Date.parse(child.updatedAt) < Date.parse(child.acceptedAt)
  )
    invalidPage()
}

/** The child named by a direct cancel, after CP retained the attributed intent. */
export function projectLeadTurnChildCancel(value: unknown, delegationId: string) {
  const data = cancelContract.responseSchema.shape.data.parse(value)
  checkChild(data.child)
  if (data.child.delegationId !== delegationId) invalidPage()
  return { binding: data, child: projectLeadTurnChild(data.child), attributed: data.attributed }
}

/** A detached, allowlisted snapshot. Retained publication is not an Adea timeline receipt. */
export function projectLeadTurnChildrenPage(value: unknown, page: ApiLeadTurnChildrenQuery) {
  const data = contract.responseSchema.shape.data.parse(value)
  if (data.children.length > (page.limit ?? 256)) invalidPage()
  const seen = new Set<string>()
  let previous = page.after
  for (const child of data.children) {
    checkChild(child)
    if (seen.has(child.delegationId)) invalidPage()
    seen.add(child.delegationId)
    if (
      previous &&
      (Date.parse(child.acceptedAt) < Date.parse(previous.acceptedAt) ||
        (Date.parse(child.acceptedAt) === Date.parse(previous.acceptedAt) &&
          child.delegationId <= previous.delegationId))
    )
      invalidPage()
    previous = child
  }
  if (
    data.next &&
    (!data.children.length ||
      data.next.acceptedAt !== previous?.acceptedAt ||
      data.next.delegationId !== previous?.delegationId)
  )
    invalidPage()
  if (
    !page.after &&
    (data.complete
      ? data.totalChildren !== data.children.length
      : data.totalChildren <= data.children.length)
  )
    invalidPage()
  const result: ApiLeadTurnChildrenPage = {
    children: data.children.map(projectLeadTurnChild),
    totalChildren: data.totalChildren,
    complete: data.complete,
    ...(data.next
      ? { next: { acceptedAt: data.next.acceptedAt, delegationId: data.next.delegationId } }
      : {}),
  }
  return { binding: data, page: result }
}
