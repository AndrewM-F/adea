// dev.machine.adeaSetup and dev.machine.adeaService: setting Adea up on an SSH machine, and
// starting, stopping, restarting, updating it and reading its logs, over the SSH connection Adea
// already has (herdr-core/machine-adea.ts). The body names a step or an action from a fixed list;
// the machine is an SSH machine this computer added. The SSH machine stays: it is the management
// link of the same machine.
import type {
  DevCommand,
  DevError,
  DevOperation,
  MachineAdeaAction,
  MachineAdeaConnect,
  MachineAdeaInstall,
  MachineAdeaStepName,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  MachineAdeaError,
  type MachineAdea,
  type MachineAdeaErrorCode,
} from '../../herdr-core/machine-adea'
import type { Machines } from '../../herdr-core/machines'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import type { ChannelAuthority } from '../channel/authority'
import { machineRefusal } from './register'

const ERROR_CODE: Record<MachineAdeaErrorCode, DevError['code']> = {
  unsupported: 'capability_unavailable',
  not_installed: 'capability_unavailable',
  needs_update: 'incompatible',
  failed: 'invalid_state',
  busy: 'invalid_state',
  invalid: 'invalid_state',
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

export function registerMachineAdeaRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  adea: MachineAdea
  machines: Pick<Machines, 'list'>
  meta?: Pick<MachineMeta, 'describe'>
}): readonly DevOperation[] {
  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw {
        code: 'channel_unauthorized',
        retryable: false,
        message: 'machines are not authorized for this scope',
      } satisfies DevError
  }
  const guarded = async <T>(machine: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (error instanceof MachineAdeaError)
        throw {
          code: ERROR_CODE[error.code],
          // A failed step is worth trying again; a choice that cannot work is not.
          retryable: error.code === 'failed' || error.code === 'busy',
          message: error.message,
        } satisfies DevError
      throw await machineRefusal(error, machine, input)
    }
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.adeaSetup': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.adeaSetup'].request(command.body)
      const machine = body.machine as string
      return guarded(machine, () =>
        input.adea.setup({
          machine,
          step: body.step as MachineAdeaStepName,
          ...(body.install !== undefined ? { install: body.install as MachineAdeaInstall } : {}),
          ...(body.connect !== undefined ? { connect: body.connect as MachineAdeaConnect } : {}),
          ...(body.listen !== undefined ? { listen: body.listen as 'tailscale' | 'lan' } : {}),
          ...(body.returnLink !== undefined ? { returnLink: body.returnLink as string } : {}),
        })
      )
    },
    'dev.machine.adeaService': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.adeaService'].request(command.body)
      const machine = body.machine as string
      return guarded(machine, () => input.adea.service(machine, body.action as MachineAdeaAction))
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  return Object.keys(handlers) as DevOperation[]
}
