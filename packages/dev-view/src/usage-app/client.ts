/*
 * The Usage app's runtime client: `dev.usage.*` over the authenticated Dev Runtime channel. Replies
 * are decoded strictly; failures surface as `UsageClientError` with the runtime's typed code.
 */
import {
  decodeUsageAppState,
  decodeUsageReport,
  type DevErrorCode,
  type Scope,
  type UsageAppState,
  type UsageReport,
  type UsageReportGranularity,
} from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../browser/command'
import type { DevRuntimeService } from '../platform'

export class UsageClientError extends Error {
  constructor(
    readonly code: DevErrorCode | 'unauthenticated',
    message: string
  ) {
    super(message)
    this.name = 'UsageClientError'
  }
}

export type UsageReportQuery = Readonly<{
  granularity: UsageReportGranularity
  since?: string
  until?: string
  timezone?: string
  onlinePrices?: boolean
  refresh?: boolean
}>

export function createUsageClient(runtime: DevRuntimeService, scope: () => Scope | undefined) {
  async function execute(
    operation: 'dev.usage.status' | 'dev.usage.setEnabled' | 'dev.usage.report',
    body: Record<string, unknown>
  ): Promise<unknown> {
    const active = scope()
    if (!active) throw new UsageClientError('unauthenticated', 'ADEA is not connected yet.')
    const reply = await runtime.execute(buildDevCommand({ operation, scope: active, body }))
    if (!reply.ok) {
      const error = reply.error as { code?: DevErrorCode; message?: string } | undefined
      throw new UsageClientError(error?.code ?? 'unavailable', error?.message ?? 'Usage failed.')
    }
    return reply.value
  }

  return {
    async status(): Promise<UsageAppState> {
      return decodeUsageAppState(await execute('dev.usage.status', {}))
    },
    async setEnabled(enabled: boolean): Promise<UsageAppState> {
      return decodeUsageAppState(await execute('dev.usage.setEnabled', { enabled }))
    },
    async report(query: UsageReportQuery): Promise<UsageReport> {
      const body: Record<string, unknown> = { granularity: query.granularity }
      for (const key of ['since', 'until', 'timezone', 'onlinePrices', 'refresh'] as const)
        if (query[key] !== undefined) body[key] = query[key]
      return decodeUsageReport(await execute('dev.usage.report', body))
    },
  }
}

export type UsageClient = ReturnType<typeof createUsageClient>

/** Turn Usage off on the host (clears its saved results). Best effort: a closed channel is fine. */
export async function turnOffUsage(runtime: DevRuntimeService): Promise<void> {
  try {
    await createUsageClient(runtime, () => runtime.preferenceScope?.()).setEnabled(false)
  } catch {
    // Nothing to clear while the runtime is unreachable; the host clears on its next turn-off.
  }
}
