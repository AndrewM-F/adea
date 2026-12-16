import {
  devOperationDefinitions,
  type DevError,
  type DevOperation,
} from '../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from './channel/authority'

export function completeRuntimeRegistration(
  authority: ChannelAuthority,
  reason?: string,
  remediation?: DevError['remediation']
) {
  const providers: DevOperation[] = []
  const typedUnavailable: DevOperation[] = []
  const unavailableReason: Record<string, string> = {}
  const matrix = {} as Record<DevOperation, 'provider' | 'typed_unavailable'>
  const registered = new Set(authority.registeredOperations())
  for (const operation of Object.keys(devOperationDefinitions) as DevOperation[]) {
    if (registered.has(operation)) {
      matrix[operation] = 'provider'
      providers.push(operation)
      continue
    }
    matrix[operation] = 'typed_unavailable'
    typedUnavailable.push(operation)
    unavailableReason[operation] = reason ?? 'no host adapter is available for this operation'
    authority.registerCommandProvider(operation, () => {
      throw {
        code: 'capability_unavailable',
        retryable: reason === undefined,
        message: reason ?? `no host adapter is available for ${operation}`,
        ...(remediation ? { remediation } : {}),
        observedAt: new Date().toISOString(),
      } satisfies DevError
    })
  }
  return Object.freeze({
    matrix: Object.freeze(matrix),
    providers: Object.freeze(providers),
    typedUnavailable: Object.freeze(typedUnavailable),
    unavailableReason: Object.freeze(unavailableReason),
  })
}
