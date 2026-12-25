// dev.machine.*: the SSH machines this runtime node can reach.
//
// Core does the connecting; what this register adds is Adea's authority:
//   - trust comes from a person: a host key is trusted only after it was
//     scanned in this process and the caller echoes back the fingerprint they
//     were shown, or when the person's own known_hosts already holds it (they
//     approved it there before), so a body can never carry a key of its own;
//   - the machine description is structured and validated (see machines.ts);
//     nothing a renderer sends is a command line;
//   - installing Core on a machine, which changes that machine, is its own
//     flag on the add, never implied;
//   - a password or passphrase ssh asks for while dialing is answered here by
//     the person, for that one question, and kept nowhere (askpass.ts).
import type {
  DevCommand,
  DevError,
  DevOperation,
  MachineDirection,
  MachineKind,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  devOperationDecoders,
  sanitizeMachineLabel,
} from '../../../../../../packages/types/src/dev-runtime'
import { sshFolderHostId } from '../../../../../../packages/types/src/machine-host'
import {
  HARNESS_FAMILIES,
  MachineError,
  VERSION_PROBED_FAMILIES,
  type HostKeyOffer,
  type MachineErrorCode,
  type Machines,
} from '../../herdr-core/machines'
import type { SshAskpass } from '../../herdr-core/askpass'
import type { MachineLiveness } from '../../herdr-core/machine-liveness'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import { RootError, type MachineRoots, type RootErrorCode } from '../../herdr-core/machine-roots'
import {
  ControlGrantStoreError,
  isSshTarget,
  type ControlGrantStore,
} from '../../pi-device/control-grants'
import type { ChannelAuthority } from '../channel/authority'
import { mapCoreError } from '../terminal/core-terminals'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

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

const ROOT_ERROR_CODE: Record<RootErrorCode, DevError['code']> = {
  unknown_root: 'not_found',
  needs_approval: 'permission_denied',
  root_missing: 'not_found',
  root_changed: 'identity_mismatch',
  path_escape: 'path_escape',
  symlink_rejected: 'symlink_rejected',
  not_a_directory: 'invalid_state',
  not_a_file: 'invalid_state',
  not_git_repo: 'not_git_repo',
  gitdir_unproven: 'gitdir_unproven',
  unavailable: 'remote_unavailable',
}

/**
 * The refusal for anything asked of a machine that is not connected, in the words Settings, Your
 * machines uses for it (adea#341). `name` is what the person calls the machine.
 */
export function machineOfflineRefusal(name: string): DevError {
  return devError(
    'remote_unavailable',
    `${name} can't be reached. Reconnect it in Your machines.`,
    true
  )
}

function isTypedRefusal(value: unknown): value is DevError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { retryable?: unknown }).retryable === 'boolean' &&
    typeof (value as { message?: unknown }).message === 'string'
  )
}

/**
 * Every failure of a machine operation as a typed refusal. A machine that is not connected answers
 * with the offline line, whatever Core said about it; any other failure keeps its own code. Before
 * this, a Core error Adea had no code for passed through untyped and the channel reported it as
 * "command frame was malformed" (adea#341).
 */
export async function machineRefusal(
  error: unknown,
  machine: string | undefined,
  input: { machines: Pick<Machines, 'list'>; meta?: Pick<MachineMeta, 'describe'> }
): Promise<DevError> {
  const typed = toDevError(error)
  if (isTypedRefusal(typed) && typed.code !== 'remote_unavailable' && typed.code !== 'timeout')
    return typed
  if (machine !== undefined) {
    const state = await input.machines.list().then(
      (machines) => machines.find((known) => known.name === machine)?.state,
      () => undefined
    )
    if (state !== undefined && state !== 'connected')
      return machineOfflineRefusal(input.meta?.describe({ ssh: machine }).nickname ?? machine)
  }
  if (isTypedRefusal(typed)) return typed
  const mapped = mapCoreError(error)
  return devError(
    mapped.code as DevError['code'],
    mapped.message,
    mapped.code === 'timeout' || mapped.code === 'unavailable'
  )
}

/** The typed refusal a machine or root error stands for; anything else is returned as it is. */
function toDevError(error: unknown): unknown {
  if (error instanceof MachineError) {
    return devError(ERROR_CODE[error.code], error.message, error.code === 'unreachable')
  }
  if (error instanceof RootError) {
    return devError(ROOT_ERROR_CODE[error.code], error.message, error.code === 'unavailable')
  }
  return error
}

/**
 * How long a terminal asked for on a machine that went offline waits for it to come back, showing
 * "Waiting for <machine> to reconnect…", before it is refused with the offline line.
 */
const TERMINAL_RECONNECT_WAIT_MS = 120_000

/**
 * What the terminal runtime needs to start a program on a machine: the directory proven under an
 * approved root, and, for a known harness family, where Adea found it on that machine. Both throw
 * the typed refusal, so the terminal register only maps and forwards it.
 */
export function machineTerminalTargets(input: {
  machines: Machines
  roots: MachineRoots
  meta?: Pick<MachineMeta, 'describe'>
  liveness?: Pick<MachineLiveness, 'whileReachable'>
}) {
  const nameOf = (machine: string) => input.meta?.describe({ ssh: machine }).nickname ?? machine
  const { liveness } = input
  return {
    /**
     * Runs the steps before a terminal starts on a machine (they only read it) while it answers.
     * One that goes offline first, or meanwhile (a link that dropped while the app still read
     * Connected), waits for it to come back and runs them again, instead of waiting out a 30 s
     * Core timeout and failing (adea#341). The start itself is never repeated.
     */
    ...(liveness
      ? {
          whileMachineReachable: <T>(machine: string, step: () => Promise<T>) =>
            liveness.whileReachable(machine, step, {
              waitMs: TERMINAL_RECONNECT_WAIT_MS,
              gaveUp: () => machineOfflineRefusal(nameOf(machine)),
            }),
        }
      : {}),
    /** The typed refusal for a failure on a machine: the offline line while it is not connected. */
    machineRefusal: (error: unknown, machine: string) => machineRefusal(error, machine, input),
    machineOfRoot: (rootId: string) =>
      input.roots.roots().find((root) => root.id === rootId)?.machine,
    isLocationSession: (runtimeSessionId: string) =>
      input.roots
        .roots()
        .some((root) => root.runtimeSessionId === runtimeSessionId && !root.needsApproval),
    resolveMachineRoot: async (rootId: string, path: string) => {
      try {
        const resolved = await input.roots.resolve(rootId, path)
        if (resolved.kind !== 'directory')
          throw new RootError('not_a_directory', 'a terminal starts in a directory')
        return {
          machine: resolved.root.machine,
          cwd: resolved.path,
          runtimeSessionId: resolved.root.runtimeSessionId,
        }
      } catch (error) {
        throw toDevError(error)
      }
    },
    resolveMachineHarness: async (machine: string, family: string) => {
      try {
        if (!(HARNESS_FAMILIES as readonly string[]).includes(family))
          throw new MachineError('invalid_target', `unknown harness ${family}`)
        const found = (await input.machines.harnesses(machine, [family])).find(
          (harness) => harness.family === family
        )
        if (!found?.path)
          throw new MachineError('hc_missing', `${family} is not installed on ${machine}`)
        // A partial install exits at once with its own error; say so instead of opening a tab
        // that closes (adea#349).
        if (found.problem)
          throw new MachineError(
            'hc_missing',
            `${family} on ${machine} needs to be reinstalled: ${found.problem}`
          )
        // An OpenCode server an earlier ADEA terminal left there blocks every new OpenCode tab.
        if (family === 'opencode') await input.machines.clearStaleOpencode(machine).catch(() => [])
        return found.path
      } catch (error) {
        throw toDevError(error)
      }
    },
  }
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
  roots: MachineRoots
  /** The questions ssh is waiting on; without it none are listed and none can be answered. */
  askpass?: Pick<SshAskpass, 'pending' | 'answer'>
  /** Nicknames, kinds, directions and removed hosts; without it machines are listed bare. */
  meta?: MachineMeta
  /** The app's own control grants: a removed machine's are revoked. */
  grants?: Pick<ControlGrantStore, 'revokeTarget'>
  now?: () => number
}): MachinesRuntimeRegistration {
  const now = input.now ?? Date.now
  const { meta } = input
  /** A machine as Core reports it, with what the person told Adea about it. */
  const describedMachine = <T extends { name: string; coreId?: string }>(machine: T): T => {
    if (!meta) return machine
    const key = machine.coreId ? meta.linkedHostKey(machine.coreId) : undefined
    return {
      ...machine,
      ...meta.describe({ ssh: machine.name }),
      ...(key ? { adeaHostKeySha256: key } : {}),
    }
  }
  /** Keys this process scanned and showed, by host:port:fingerprint. */
  const offered = new Map<string, { offer: HostKeyOffer; expiresAt: number }>()
  const offerKey = (host: string, port: number, fingerprint: string) =>
    `${host}:${port}:${fingerprint}`

  function requireScope(command: DevCommand): void {
    if (!sameScope(command.scope, input.scope))
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
  }

  /** Runs a machine operation; a failure is always a typed refusal (see machineRefusal). */
  async function guarded<T>(run: () => Promise<T>, machine?: () => string | undefined): Promise<T> {
    try {
      return await run()
    } catch (error) {
      let name: string | undefined
      try {
        name = machine?.()
      } catch {
        name = undefined
      }
      throw await machineRefusal(error, name, input)
    }
  }
  /** Folders approved on the machine that had this name are asked about again, never handed on. */
  const askAgainOn = (machine: string) => {
    if (input.roots.roots(machine).length > 0) input.roots.askAgain(machine)
  }
  const machineOfRoot = (rootId: unknown) => () =>
    typeof rootId === 'string'
      ? input.roots.roots().find((root) => root.id === rootId)?.machine
      : undefined

  const page = <T>(items: readonly T[]) => ({ items, observedAt: new Date(now()).toISOString() })
  const hostOf = (body: Record<string, unknown>) => ({
    host: body.host as string,
    ...(body.port !== undefined ? { port: body.port as number } : {}),
    ...(body.user !== undefined ? { user: body.user as string } : {}),
  })

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.list': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.list'].request(command.body)
      return guarded(async () => page((await input.machines.list()).map(describedMachine)))
    },

    'dev.machine.scanHostKeys': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.scanHostKeys'].request(command.body)
      return guarded(async () => {
        const offers = await input.machines.scanHostKeys(hostOf(body))
        const expiresAt = now() + OFFER_LIFETIME_MS
        for (const [key, entry] of offered) if (entry.expiresAt <= now()) offered.delete(key)
        for (const offer of offers)
          offered.set(offerKey(offer.host, offer.port, offer.fingerprint), { offer, expiresAt })
        return page(offers.map(shown))
      })
    },

    'dev.machine.sshHosts': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.sshHosts'].request(command.body)
      return guarded(async () => {
        const hosts = await input.machines.configHosts()
        // Which hosts a listed machine was added from, and which were removed. A Core that is not
        // up lists nothing, so nothing reads as added.
        const names = await input.machines.list().then(
          (machines) => machines.map((machine) => machine.name),
          () => [] as string[]
        )
        const addedHosts = new Set([...names, ...names.flatMap((name) => meta?.hostOf(name) ?? [])])
        const removedHosts = new Set(meta?.tombstones().map((tombstone) => tombstone.host) ?? [])
        return page(
          hosts.map((host) => {
            const alreadyAdded = addedHosts.has(host.alias)
            return {
              ...host,
              alreadyAdded,
              previouslyRemoved: !alreadyAdded && removedHosts.has(host.alias),
            }
          })
        )
      })
    },

    'dev.machine.trustKnownHost': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.trustKnownHost'].request(command.body)
      return guarded(async () =>
        page((await input.machines.trustKnownHost(hostOf(body))).map(shown))
      )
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
      const direction = (body.direction as MachineDirection | undefined) ?? 'this-controls-it'
      // ssh lets this machine run things there; the other way needs Adea on that machine.
      if (direction !== 'this-controls-it')
        throw devError(
          'invalid_state',
          'an SSH machine is controlled from here; two-way needs ADEA on that machine'
        )
      if (body.nickname !== undefined && sanitizeMachineLabel(body.nickname) === undefined)
        throw devError('invalid_state', 'the nickname has nothing to show')
      return guarded(async () => {
        // Also when the machine went another way than Remove, or before folders were asked again.
        const name = body.name as string
        if (!(await input.machines.list()).some((machine) => machine.name === name))
          askAgainOn(name)
        const added = await input.machines.add(
          {
            name,
            host: body.host as string,
            ...(body.port !== undefined ? { port: body.port as number } : {}),
            ...(body.user !== undefined ? { user: body.user as string } : {}),
            ...(body.identityFile !== undefined
              ? { identityFile: body.identityFile as string }
              : {}),
          },
          {
            install: body.install === true,
            temporary: body.temporary === true,
          }
        )
        if (!meta) return added
        // The nickname starts as the host the person picked: the SSH Host alias.
        const host = body.host as string
        meta.revive(host)
        return {
          ...added,
          ...meta.set(
            { ssh: added.name },
            {
              nickname: (body.nickname as string | undefined) ?? host,
              ...(body.kind !== undefined ? { kind: body.kind as MachineKind } : {}),
              direction,
              host,
            }
          ),
        }
      })
    },

    'dev.machine.reconnect': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.reconnect'].request(command.body)
      // Core's own reason stays: Reconnect is where the person acts on it.
      return guarded(async () =>
        describedMachine(await input.machines.reconnect(body.name as string))
      )
    },

    'dev.machine.rename': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.rename'].request(command.body)
      return guarded(async () => {
        const renamed = await input.machines.rename(body.name as string, body.newName as string)
        meta?.rename(body.name as string, renamed.name)
        return describedMachine(renamed)
      })
    },

    'dev.machine.askpassList': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.askpassList'].request(command.body)
      return page(input.askpass?.pending() ?? [])
    },

    'dev.machine.askpassAnswer': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.askpassAnswer'].request(command.body)
      const id = body.id as string
      const secret = body.secret as string | undefined
      if (secret !== undefined && /[\r\n]/.test(secret))
        throw devError('invalid_state', 'an answer is one line')
      const prompt = input.askpass?.pending().find((entry) => entry.id === id)
      // The answer goes to the one ssh that asked; it is not echoed, kept or logged.
      if (!prompt || !input.askpass?.answer(id, secret))
        throw devError('not_found', 'that question is no longer waiting for an answer')
      return prompt
    },

    'dev.machine.remove': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.remove'].request(command.body)
      return guarded(async () => {
        const name = body.name as string
        const known = (await input.machines.list()).find((machine) => machine.name === name)
        if (!known) throw new MachineError('unknown_machine', `no machine named ${name}`)
        // Before the machine goes, so a failure here never leaves its access behind. A grants file
        // that cannot be read refuses every peer already, and must not keep the machine.
        try {
          const target = sshFolderHostId(name)
          if (isSshTarget(target)) input.grants?.revokeTarget(target)
        } catch (error) {
          if (!(error instanceof ControlGrantStoreError)) throw error
        }
        askAgainOn(name)
        await input.machines.remove(name)
        const description = meta?.describe({ ssh: name }) ?? {}
        meta?.forget({ ssh: name })
        return { ...known, ...description }
      })
    },
  }

  Object.assign(handlers, {
    'dev.machine.roots': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.roots'].request(command.body)
      return page(input.roots.roots(body.machine as string | undefined))
    },

    'dev.machine.harnesses': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.harnesses'].request(command.body)
      return guarded(
        async () => {
          const machine = body.machine as string
          if (!(await input.machines.list()).some((known) => known.name === machine))
            throw new MachineError('unknown_machine', `no machine named ${machine}`)
          return page(await input.machines.harnesses(machine, VERSION_PROBED_FAMILIES))
        },
        () => body.machine as string
      )
    },

    'dev.machine.rootAdd': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.rootAdd'].request(command.body)
      // Only a machine that is added (and so has an approved host key) can hold a root.
      return guarded(
        async () => {
          const machine = body.machine as string
          if (!(await input.machines.list()).some((known) => known.name === machine))
            throw new MachineError('unknown_machine', `no machine named ${machine}`)
          return input.roots.add(machine, body.path as string, body.label as string | undefined)
        },
        () => body.machine as string
      )
    },

    'dev.machine.rootRemove': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.rootRemove'].request(command.body)
      return guarded(async () => input.roots.remove(body.rootId as string))
    },

    'dev.machine.fileList': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.fileList'].request(command.body)
      return guarded(
        async () =>
          page(await input.roots.listDirectory(body.rootId as string, (body.path as string) ?? '')),
        machineOfRoot(body.rootId)
      )
    },

    'dev.machine.fileRead': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.fileRead'].request(command.body)
      return guarded(
        () => input.roots.readFile(body.rootId as string, body.path as string),
        machineOfRoot(body.rootId)
      )
    },

    'dev.machine.fileWrite': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.fileWrite'].request(command.body)
      return guarded(async () => {
        await input.roots.writeFile(body.rootId as string, body.path as string, body.text as string)
        return { path: body.path as string, bytes: Buffer.byteLength(body.text as string) }
      }, machineOfRoot(body.rootId))
    },

    'dev.machine.gitStatus': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.gitStatus'].request(command.body)
      return guarded(
        () => input.roots.gitStatus(body.rootId as string, (body.path as string) ?? ''),
        machineOfRoot(body.rootId)
      )
    },

    'dev.machine.gitDiff': async (command: DevCommand) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.gitDiff'].request(command.body)
      return guarded(
        () =>
          input.roots.gitDiff(body.rootId as string, (body.path as string) ?? '', {
            staged: body.staged === true,
            ...(body.file !== undefined ? { path: body.file as string } : {}),
          }),
        machineOfRoot(body.rootId)
      )
    },
  })

  for (const [operation, handler] of Object.entries(handlers)) {
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  }
  return { commands: Object.keys(handlers) as DevOperation[] }
}
