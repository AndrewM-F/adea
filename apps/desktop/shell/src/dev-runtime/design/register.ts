// `dev.design.*`: the Design app's saved canvases and design-tool MCP servers (./store.ts).
import type { DevError, DevOperation } from '../../../../../../packages/types/src/dev-runtime'
import {
  devOperationDecoders,
  type DesignState,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { DesignStore } from './store'

function toDevError(error: unknown): DevError {
  return {
    code: 'invalid_state',
    retryable: false,
    message: error instanceof Error ? error.message : 'the Design state was refused',
  }
}

export function registerDesignRuntime(
  input: Readonly<{ authority: ChannelAuthority; store: DesignStore }>
): readonly DevOperation[] {
  const handlers: Partial<Record<DevOperation, (body: unknown) => unknown>> = {
    'dev.design.state': (body) => {
      devOperationDecoders['dev.design.state'].request(body)
      return input.store.state()
    },
    'dev.design.save': (body) => {
      const decoded = devOperationDecoders['dev.design.save'].request(body)
      return input.store.save(decoded as unknown as DesignState)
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
