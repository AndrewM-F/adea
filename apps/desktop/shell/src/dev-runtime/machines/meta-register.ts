// dev.machine.describe: the person's nickname and kind for a machine, SSH or paired directly, and
// the default execution mode for the sessions this computer starts there (adea#325).
//
// Both kinds of machine share Adea's description store (herdr-core/machine-meta.ts), so one
// operation serves both; it is registered whenever either kind is, and only describes a machine
// that is listed. The direction is chosen when a machine is added and is not changed here.
import type {
  DevCommand,
  DevError,
  DevOperation,
  MachineKind,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  devOperationDecoders,
  sanitizeMachineLabel,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ExecutionMode } from '../../../../../../packages/types/src/execution-mode'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import type { ChannelAuthority } from '../channel/authority'

function devError(code: DevError['code'], message: string): DevError {
  return { code, retryable: false, message }
}

export function registerMachineMetaRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  meta: MachineMeta
  /** The SSH machines' names, when SSH machines are available here. */
  sshNames?: () => Promise<readonly string[]>
  /** The directly paired machines' ids, when direct pairing is available here. */
  directIds?: () => readonly string[]
}): readonly DevOperation[] {
  input.authority.registerCommandProvider('dev.machine.describe', async (command: DevCommand) => {
    const { scope } = command
    if (
      scope.accountId !== input.scope.accountId ||
      scope.workspaceId !== input.scope.workspaceId ||
      scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
    const body = devOperationDecoders['dev.machine.describe'].request(command.body)
    const name = body.name as string | undefined
    const directId = body.directId as string | undefined
    if ((name === undefined) === (directId === undefined))
      throw devError('invalid_state', 'name one machine: an SSH name or a paired id')
    if (body.nickname !== undefined && sanitizeMachineLabel(body.nickname) === undefined)
      throw devError('invalid_state', 'the nickname has nothing to show')
    const listed =
      name !== undefined
        ? ((await input.sshNames?.().catch(() => [] as string[])) ?? []).includes(name)
        : (input.directIds?.() ?? []).includes(directId!)
    if (!listed) throw devError('not_found', 'no such machine')
    return input.meta.set(name !== undefined ? { ssh: name } : { direct: directId! }, {
      ...(body.nickname !== undefined ? { nickname: body.nickname as string } : {}),
      ...(body.kind !== undefined ? { kind: body.kind as MachineKind } : {}),
      ...(body.executionMode !== undefined
        ? { executionMode: body.executionMode as ExecutionMode }
        : {}),
    })
  })
  return ['dev.machine.describe']
}
