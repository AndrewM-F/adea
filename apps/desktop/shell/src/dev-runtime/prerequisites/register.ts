// `dev.prerequisites.*`: the execution prerequisites of this machine (../../prerequisites). Status
// is cheap (probes are cached; `refresh` rechecks). Install takes `approved: true`, which only the
// person's click sends, starts the install in the background and answers at once; the caller
// follows it with status. A paired machine reaches these through the peer route (peer-dev.ts):
// status at the read tier, the rest at the operate tier, audited like other manage operations.
import type {
  DevError,
  DevOperation,
  PrerequisiteId,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { PrerequisiteServiceError, type PrerequisiteService } from '../../prerequisites/service'

function toDevError(error: unknown): DevError {
  if (error instanceof PrerequisiteServiceError)
    return { code: error.code, retryable: false, message: error.message }
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error)
    return error as DevError
  return {
    code: 'unavailable',
    retryable: true,
    message: error instanceof Error ? error.message : 'the prerequisite check failed',
  }
}

export function registerPrerequisitesRuntime(
  input: Readonly<{ authority: ChannelAuthority; service: PrerequisiteService }>
): readonly DevOperation[] {
  const handlers: Partial<Record<DevOperation, (body: unknown) => Promise<unknown>>> = {
    'dev.prerequisites.status': async (body) => {
      const decoded = devOperationDecoders['dev.prerequisites.status'].request(body)
      return input.service.status({ refresh: decoded.refresh === true })
    },
    'dev.prerequisites.install': async (body) => {
      const decoded = devOperationDecoders['dev.prerequisites.install'].request(body)
      return input.service.install(decoded.prerequisiteId as PrerequisiteId)
    },
    'dev.prerequisites.cancel': async (body) => {
      const decoded = devOperationDecoders['dev.prerequisites.cancel'].request(body)
      return input.service.cancel(decoded.prerequisiteId as PrerequisiteId)
    },
    'dev.prerequisites.defer': async (body) => {
      const decoded = devOperationDecoders['dev.prerequisites.defer'].request(body)
      return input.service.defer(
        decoded.prerequisiteId as PrerequisiteId,
        decoded.deferred === true
      )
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
