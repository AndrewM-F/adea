/*
 * Plugins › Skills over the Dev Runtime channel: inventory, search, preview, plan, apply and
 * cancel. Every call is local to the desktop runtime and needs no account. Where no desktop
 * runtime answers (the web app on its own), `available()` is false and every call fails with
 * `unavailable`, so the UI shows what it needs instead of pretending.
 */
import {
  SKILL_ERROR_CODES,
  decodeSkillCancelResult,
  decodeSkillInventorySnapshot,
  decodeSkillPlan,
  decodeSkillPreview,
  decodeSkillReceipt,
  decodeSkillSearchResult,
  type SkillErrorCode,
  type SkillInventorySnapshot,
  type SkillPlan,
  type SkillPlanRequest,
  type SkillPreview,
  type SkillReceipt,
  type SkillScope,
  type SkillSearchResult,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_skills_apply,
  devOperationMetadataFor_dev_skills_cancel,
  devOperationMetadataFor_dev_skills_inventory,
  devOperationMetadataFor_dev_skills_plan,
  devOperationMetadataFor_dev_skills_preview,
  devOperationMetadataFor_dev_skills_search,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from './browser/command-core'
import type { DevRuntimeService } from './platform'

export type SkillsClientErrorCode = SkillErrorCode | 'unavailable' | 'denied'

export class SkillsClientError extends Error {
  readonly code: SkillsClientErrorCode
  readonly retryAfterMs: number | undefined

  constructor(code: SkillsClientErrorCode, message: string, retryAfterMs?: number) {
    super(message)
    this.name = 'SkillsClientError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

export type SkillsClient = Readonly<{
  /** Whether a desktop runtime is bound to answer skills operations. */
  available(): boolean
  inventory(
    input: Readonly<{ scopes: readonly SkillScope[]; projectRoot?: string; refresh?: boolean }>
  ): Promise<SkillInventorySnapshot>
  search(
    input: Readonly<{ query: string; limit?: number; operationId?: string }>
  ): Promise<SkillSearchResult>
  preview(
    input: Readonly<{ source: string; ref?: string; operationId?: string }>
  ): Promise<SkillPreview>
  plan(request: SkillPlanRequest): Promise<SkillPlan>
  apply(input: Readonly<{ planId: string; operationId?: string }>): Promise<SkillReceipt>
  cancel(operationId: string): Promise<boolean>
}>

type Metadata = Parameters<typeof buildDevCommandFromMetadata>[0]

const SKILL_CODES: ReadonlySet<string> = new Set(SKILL_ERROR_CODES)

const defined = <T extends Record<string, unknown>>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))

/** The skills client for one runtime. */
export function createSkillsClient(runtime: DevRuntimeService): SkillsClient {
  const call = async <T>(
    metadata: Metadata,
    body: Record<string, unknown>,
    decode: (value: unknown) => T
  ): Promise<T> => {
    const scope = runtime.preferenceScope?.()
    if (!scope) throw new SkillsClientError('unavailable', 'Open ADEA on your computer.')
    const reply = await runtime.execute(buildDevCommandFromMetadata(metadata, { scope, body }))
    if (reply.ok) return decode(reply.value)
    const { error } = reply
    const action = error.remediation?.action
    const retry = Number(error.remediation?.parameters?.retryAfterMs)
    const code: SkillsClientErrorCode =
      action && SKILL_CODES.has(action)
        ? (action as SkillErrorCode)
        : error.code === 'capability_denied' || error.code === 'permission_denied'
          ? 'denied'
          : 'unavailable'
    throw new SkillsClientError(code, error.message, Number.isFinite(retry) ? retry : undefined)
  }

  return {
    available: () => runtime.preferenceScope?.() !== undefined,
    inventory: (input) =>
      call(
        devOperationMetadataFor_dev_skills_inventory,
        defined({
          scopes: [...input.scopes],
          projectRoot: input.projectRoot,
          refresh: input.refresh,
        }),
        decodeSkillInventorySnapshot
      ),
    search: (input) =>
      call(
        devOperationMetadataFor_dev_skills_search,
        defined({ ...input }),
        decodeSkillSearchResult
      ),
    preview: (input) =>
      call(devOperationMetadataFor_dev_skills_preview, defined({ ...input }), decodeSkillPreview),
    plan: (request) =>
      call(
        devOperationMetadataFor_dev_skills_plan,
        defined({
          ...request,
          ...(request.skills ? { skills: [...request.skills] } : {}),
          ...(request.entryIds ? { entryIds: [...request.entryIds] } : {}),
          harnesses: [...request.harnesses],
        }),
        decodeSkillPlan
      ),
    apply: (input) =>
      call(devOperationMetadataFor_dev_skills_apply, defined({ ...input }), decodeSkillReceipt),
    cancel: async (operationId) =>
      (
        await call(
          devOperationMetadataFor_dev_skills_cancel,
          { operationId },
          decodeSkillCancelResult
        )
      ).cancelled,
  }
}
