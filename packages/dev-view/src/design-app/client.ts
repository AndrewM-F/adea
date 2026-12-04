/*
 * The Design app's runtime client: `dev.design.*` over the authenticated Dev Runtime channel.
 * Replies are decoded strictly; failures surface as `DesignClientError` with the runtime's code.
 */
import {
  decodeDesignState,
  type DesignState,
  type DevErrorCode,
  type Scope,
} from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../browser/command'
import type { DevRuntimeService } from '../platform'

export class DesignClientError extends Error {
  constructor(
    readonly code: DevErrorCode | 'unauthenticated',
    message: string
  ) {
    super(message)
    this.name = 'DesignClientError'
  }
}

export type DesignClient = Readonly<{
  state(): Promise<DesignState>
  save(next: DesignState): Promise<DesignState>
}>

export function createDesignClient(
  runtime: DevRuntimeService,
  scope: () => Scope | undefined
): DesignClient {
  async function execute(
    operation: 'dev.design.state' | 'dev.design.save',
    body: Record<string, unknown>
  ): Promise<DesignState> {
    const active = scope()
    if (!active) throw new DesignClientError('unauthenticated', 'ADEA is not connected yet.')
    const reply = await runtime.execute(buildDevCommand({ operation, scope: active, body }))
    if (!reply.ok) {
      const error = reply.error as { code?: DevErrorCode; message?: string } | undefined
      throw new DesignClientError(error?.code ?? 'unavailable', error?.message ?? 'Design failed.')
    }
    return decodeDesignState(reply.value)
  }
  return {
    state: () => execute('dev.design.state', {}),
    save: (next) =>
      execute('dev.design.save', {
        canvases: next.canvases.map(({ id, provider, name, url }) => ({ id, provider, name, url })),
        connections: next.connections.map(({ provider, name, mcpUrl, agents }) => ({
          provider,
          name,
          mcpUrl,
          agents,
        })),
      }),
  }
}
