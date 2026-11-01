// dev.machine.*: the SSH machines this runtime node can reach.
//
// Core does the connecting; what this register adds is Adea's authority:
//   - trust comes from a person: a host key is trusted only after it was
//     scanned in this process and the caller echoes back the fingerprint they
//     were shown, so a body can never carry a key of its own;
//   - the machine description is structured and validated (see machines.ts);
//     nothing a renderer sends is a command line;
//   - installing Core on a machine, which changes that machine, is its own
//     flag on the add, never implied.
import type {
  DevCommand,
  DevError,
  DevOperation,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  MachineError,
  type HostKeyOffer,
  type MachineErrorCode,
  type Machines,
} from '../../herdr-core/machines'
import type { ChannelAuthority } from '../channel/authority'

export type MachinesRuntimeRegistration = Readonly<{
  commands: readonly DevOperation[]
}>

const OFFER_LIFETIME_MS = 10 * 60_000

const ERROR_CODE: Record<MachineErrorCode, DevError['code']> = {
  invalid_target: 'invalid_state',
  host_key_untrusted: 'remote_host_untrusted',
  host_key_scan_failed: 'remote_unavailable',
  unreachable: 'remote_unavailable',
  hc_missing: 'capability_unavailable',
  incompatible: 'incompatible',
  needs_update: 'incompatible',
  name_taken: 'name_collision',
  already_added: 'name_collision',
  unknown_machine: 'not_found',
}

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

function failure(error: unknown): never {
  if (error instanceof MachineError) {
    throw devError(ERROR_CODE[error.code], error.message, error.code === 'unreachable')
  }
  throw error
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

function shown(offer: HostKeyOffer): Omit<HostKeyOffer, 'entry'> {
  return {
    host: offer.host,
    port: offer.port,
    keyType: offer.keyType,
    fingerprint: offer.fingerprint,
  }
}

export function registerMachinesRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  machines: Machines
  now?: () => number
}): MachinesRuntimeRegistration {
  const now = input.now ?? Date.now
  /** Keys this process scanned and showed, by host:port:fingerprint. */
  const offered = new Map<string, { offer: HostKeyOffer; expiresAt: number }>()
  const offerKey = (host: string, port: number, fingerprint: string) =>
    `${host}:${port}:${fingerprint}`

  function requireScope(command: DevCommand): void {
    if (!sameScope(command.scope, input.scope))
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
  }

  async function guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      return failure(error)
    }
  }

  const page = <T>(items: readonly T[]) => ({ items, observedAt: new Date(now()).toISOString() })

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.list': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.list'].request(command.body)
      return guarded(async () => page(await input.machines.list()))
    },

    'dev.machine.scanHostKeys': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.scanHostKeys'].request(command.body)
      return guarded(async () => {
        const offers = await input.machines.scanHostKeys({
          host: body.host as string,
          port: (body.port as number | undefined) ?? 22,
        })
        const expiresAt = now() + OFFER_LIFETIME_MS
        for (const [key, entry] of offered) if (entry.expiresAt <= now()) offered.delete(key)
        for (const offer of offers)
          offered.set(offerKey(offer.host, offer.port, offer.fingerprint), { offer, expiresAt })
        return page(offers.map(shown))
      })
    },

    'dev.machine.trustHostKey': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.trustHostKey'].request(command.body)
      const key = offerKey(body.host as string, body.port as number, body.fingerprint as string)
      const pending = offered.get(key)
      if (!pending || pending.expiresAt <= now()) {
        offered.delete(key)
        throw devError(
          'remote_host_untrusted',
          'that host key was not just shown; scan the machine again and approve what is shown'
        )
      }
      return guarded(async () => {
        input.machines.trustHostKey(pending.offer)
        offered.delete(key)
        return shown(pending.offer)
      })
    },

    'dev.machine.add': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.add'].request(command.body)
      return guarded(() =>
        input.machines.add(
          {
            name: body.name as string,
            host: body.host as string,
            ...(body.port !== undefined ? { port: body.port as number } : {}),
            user: body.user as string,
            ...(body.identityFile !== undefined
              ? { identityFile: body.identityFile as string }
              : {}),
          },
          {
            install: body.install === true,
            temporary: body.temporary === true,
          }
        )
      )
    },

    'dev.machine.reconnect': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.reconnect'].request(command.body)
      return guarded(() => input.machines.reconnect(body.name as string))
    },

    'dev.machine.rename': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.rename'].request(command.body)
      return guarded(() => input.machines.rename(body.name as string, body.newName as string))
    },

    'dev.machine.remove': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.remove'].request(command.body)
      return guarded(async () => {
        const name = body.name as string
        const known = (await input.machines.list()).find((machine) => machine.name === name)
        if (!known) throw new MachineError('unknown_machine', `no machine named ${name}`)
        await input.machines.remove(name)
        return known
      })
    },
  }

  for (const [operation, handler] of Object.entries(handlers)) {
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  }
  return { commands: Object.keys(handlers) as DevOperation[] }
}
