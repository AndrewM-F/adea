// `dev.prerequisites.*` over the Dev Runtime command path, for one machine. The scope names the
// machine: this app's own scope reaches this computer, a paired or account machine's scope goes
// through the peer route (apps/web desktop-peer-router.ts), so every check and install runs on
// the machine the scope belongs to, never on the device showing the UI.
import type { DevCommand, DevErrorCode, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import {
  decodeHostPrerequisiteReport,
  type HostPrerequisiteReport,
  type PrerequisiteId,
} from '@adea-ai/types/dev-runtime-prerequisites'
import {
  devOperationMetadataFor_dev_prerequisites_cancel,
  devOperationMetadataFor_dev_prerequisites_defer,
  devOperationMetadataFor_dev_prerequisites_install,
  devOperationMetadataFor_dev_prerequisites_status,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { announcePrerequisiteReport } from './report-events'

export class PrerequisiteClientError extends Error {
  constructor(
    readonly code: DevErrorCode | 'unauthenticated',
    message: string
  ) {
    super(message)
    this.name = 'PrerequisiteClientError'
  }
}

/** One machine's prerequisites. Every call answers with that machine's whole report. */
export type PrerequisitePort = Readonly<{
  status(options?: Readonly<{ refresh?: boolean }>): Promise<HostPrerequisiteReport>
  /** Only from the person's click: the request carries their approval. */
  install(id: PrerequisiteId): Promise<HostPrerequisiteReport>
  cancel(id: PrerequisiteId): Promise<HostPrerequisiteReport>
  defer(id: PrerequisiteId, deferred: boolean): Promise<HostPrerequisiteReport>
}>

const operations = {
  status: devOperationMetadataFor_dev_prerequisites_status,
  install: devOperationMetadataFor_dev_prerequisites_install,
  cancel: devOperationMetadataFor_dev_prerequisites_cancel,
  defer: devOperationMetadataFor_dev_prerequisites_defer,
} satisfies Record<string, BoundDevOperationMetadata>

export function runtimePrerequisitePort(
  options: Readonly<{
    execute: (command: DevCommand) => Promise<DevReply>
    /** The target machine's scope; undefined while it is unknown (not connected yet). */
    scope: () => Scope | undefined
  }>
): PrerequisitePort {
  async function call(
    operation: keyof typeof operations,
    body: Record<string, unknown>
  ): Promise<HostPrerequisiteReport> {
    const scope = options.scope()
    if (!scope)
      throw new PrerequisiteClientError('unauthenticated', 'That machine is not connected.')
    const reply = await options.execute(
      buildDevCommandFromMetadata(operations[operation], {
        scope,
        body,
        ...(operation !== 'status' ? { idempotencyKey: crypto.randomUUID() } : {}),
      })
    )
    if (!reply.ok)
      throw new PrerequisiteClientError(
        reply.error.code ?? 'unavailable',
        reply.error.message ?? 'That machine did not answer.'
      )
    const report = decodeHostPrerequisiteReport(reply.value)
    announcePrerequisiteReport(scope, report)
    return report
  }
  return {
    status: (request) => call('status', request?.refresh ? { refresh: true } : {}),
    install: (id) => call('install', { prerequisiteId: id, approved: true }),
    cancel: (id) => call('cancel', { prerequisiteId: id }),
    defer: (id, deferred) => call('defer', { prerequisiteId: id, deferred }),
  }
}
