// dev.machine.direct*: machines paired directly with `adea serve --listen` and a one-time code.
//
// The shell holds each session's keys (pi-device/direct-machines.ts); the window sends the invite
// line the person pasted and gets back summaries, never a key or a code.
import type {
  DevCommand,
  DevError,
  DevOperation,
  DirectMachine,
  MachineDirection,
  MachineKind,
  NearbyMachines,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  DirectMachineError,
  type DirectMachineErrorCode,
  type DirectMachines,
} from '../../pi-device/direct-machines'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import type { LanBrowser } from '../../lan/lan-discovery'
import type { ChannelAuthority } from '../channel/authority'

const ERROR_CODE: Record<DirectMachineErrorCode, DevError['code']> = {
  invite_invalid: 'invalid_state',
  name_invalid: 'invalid_state',
  name_taken: 'name_collision',
  unknown_machine: 'not_found',
  unreachable: 'remote_unavailable',
  wrong_code: 'permission_denied',
  refused: 'permission_denied',
  store_corrupt: 'corrupt_state',
}

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

function toDevError(error: unknown): unknown {
  if (error instanceof DirectMachineError)
    return devError(ERROR_CODE[error.code], error.message, error.code === 'unreachable')
  return error
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

export function registerDirectMachinesRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  direct: DirectMachines
  /** Kinds and directions the person chose; without it machines are listed bare. */
  meta?: MachineMeta
  /** ADEA machines advertising on the LAN (adea#331); without it nearby reads as unavailable. */
  lan?: LanBrowser
  now?: () => number
  outboundOnly?: boolean
}): readonly DevOperation[] {
  const now = input.now ?? Date.now
  const { meta } = input
  const described = (machine: DirectMachine): DirectMachine =>
    meta ? { ...machine, ...meta.describe({ direct: machine.id }) } : machine
  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
  }
  const guarded = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      throw toDevError(error)
    }
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.directList': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.directList'].request(command.body)
      return guarded(() => ({
        items: input.direct.list().map(described),
        observedAt: new Date(now()).toISOString(),
      }))
    },
    'dev.machine.directPair': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.directPair'].request(command.body)
      if (
        input.outboundOnly &&
        body.direction !== undefined &&
        body.direction !== 'this-controls-it'
      )
        throw devError('capability_unavailable', 'Client-only mode supports outbound pairing.')
      return guarded(async () => {
        const paired = await input.direct.pair({
          invite: body.invite as string,
          name: body.name as string,
          ...(body.direction === undefined
            ? {}
            : { direction: body.direction as MachineDirection }),
        })
        if (!meta) return paired
        // The direction is kept as chosen; what each side may do is granted elsewhere.
        return {
          ...paired,
          ...meta.set(
            { direct: paired.id },
            {
              direction: (body.direction as MachineDirection | undefined) ?? 'this-controls-it',
              ...(body.kind !== undefined ? { kind: body.kind as MachineKind } : {}),
            }
          ),
        }
      })
    },
    'dev.machine.directCheck': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.directCheck'].request(command.body)
      return guarded(async () =>
        described(
          await input.direct.check(body.id as string, (machineCode) => {
            const matches =
              input.lan?.snapshot().items.filter((item) => item.machineCode === machineCode) ?? []
            return matches.length === 1 ? matches[0]!.addresses : []
          })
        )
      )
    },
    'dev.machine.directUse': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.directUse'].request(command.body)
      return guarded(async () => ({
        items: (await input.direct.use(body.id as string | undefined)).map(described),
        observedAt: new Date(now()).toISOString(),
      }))
    },
    'dev.machine.nearby': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.nearby'].request(command.body)
      if (!input.lan)
        return {
          status: 'unavailable',
          reason: 'Local discovery is not available here.',
          items: [],
          observedAt: new Date(now()).toISOString(),
        } satisfies NearbyMachines
      const seen = input.lan.snapshot()
      // A machine paired already is marked by its code: seeing it again adds no second row.
      const paired = new Map<string, string | undefined>()
      for (const machine of input.direct.list()) {
        if (machine.state === 'revoked') continue
        paired.set(machine.machineCode, paired.has(machine.machineCode) ? undefined : machine.id)
      }
      return {
        ...seen,
        items: seen.items.map((item) => {
          const pairedId = paired.get(item.machineCode)
          return pairedId ? { ...item, pairedId } : item
        }),
      } satisfies NearbyMachines
    },
    'dev.machine.directRemove': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.directRemove'].request(command.body)
      return guarded(async () => {
        const removed = described(await input.direct.remove(body.id as string))
        meta?.forget({ direct: removed.id })
        return removed
      })
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  return Object.keys(handlers) as DevOperation[]
}
