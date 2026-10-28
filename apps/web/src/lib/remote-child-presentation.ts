import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  devOperationDecoders,
  type RemoteRuntimeSession,
  type Scope,
} from '@adea-ai/types/dev-runtime'

/** Always asks the desktop authority again; a prior view is not an attachment credential. */
export async function openRemoteChild(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  selector: Readonly<{ intentId: string; delegationId: string }>
): Promise<RemoteRuntimeSession> {
  const command = buildDevCommand({ operation: 'dev.session.attachRemote', scope, body: selector })
  const raw = await runtime.execute(command)
  const reply = devOperationDecoders['dev.session.attachRemote'].reply(raw)
  if (!reply.ok || reply.requestId !== command.requestId)
    throw new Error('Remote session unavailable')
  const session = reply.value as RemoteRuntimeSession
  if (
    session.scope.accountId !== scope.accountId ||
    session.scope.workspaceId !== scope.workspaceId ||
    session.scope.runtimeNodeId !== scope.runtimeNodeId ||
    session.remote.intentId !== selector.intentId ||
    session.remote.delegationId !== selector.delegationId ||
    session.lifecycle !== 'active'
  )
    throw new Error('Remote session unavailable')
  return session
}
