// `dev.usage.*`: the Usage app's operations over the ccusage host (./ccusage.ts). Status and the
// opt-in are cheap; a report runs the bundled ccusage at most once per range and cache window.
import type { DevError, DevOperation } from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { UsageHostError, type CcusageHost, type UsageReportRequest } from './ccusage'

function toDevError(error: unknown): DevError {
  if (error instanceof UsageHostError)
    return { code: error.code, retryable: error.code !== 'invalid_state', message: error.message }
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error)
    return error as DevError
  return {
    code: 'unavailable',
    retryable: true,
    message: error instanceof Error ? error.message : 'the Usage host failed',
  }
}

export function registerUsageRuntime(
  input: Readonly<{ authority: ChannelAuthority; host: CcusageHost }>
): readonly DevOperation[] {
  const handlers: Partial<Record<DevOperation, (body: unknown) => Promise<unknown> | unknown>> = {
    'dev.usage.status': (body) => {
      devOperationDecoders['dev.usage.status'].request(body)
      return input.host.status()
    },
    'dev.usage.setEnabled': (body) => {
      const decoded = devOperationDecoders['dev.usage.setEnabled'].request(body)
      return input.host.setEnabled(decoded.enabled === true)
    },
    'dev.usage.report': (body) => {
      const decoded = devOperationDecoders['dev.usage.report'].request(body)
      return input.host.report(decoded as unknown as UsageReportRequest)
    },
  }
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command.body)
      } catch (error) {
        throw toDevError(error)
      }
    })
  }
  return Object.keys(handlers) as DevOperation[]
}
