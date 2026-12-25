/*
 * The Machines section's reads and actions, kept apart from the rendering so
 * the flow is testable without a DOM. Adding starts from the person's own SSH
 * setup: their `~/.ssh/config` aliases are suggested, and a host their
 * known_hosts already trusts is added without asking again. Otherwise trust is
 * the person's here: scan, show the fingerprint, trust exactly that
 * fingerprint, then add. Installing Core on a machine changes that machine, so it is its own step
 * after the add reports Core missing, never a default. Nothing here is a
 * command line or a raw Core call: every action is a typed dev.machine.*
 * operation the runtime authorizes.
 */
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { RESTART_DESKTOP_IN_FULL_MODE } from '@adea-ai/types/dev-runtime-errors'
import type {
  AskpassPrompt,
  DevError,
  DirectMachine,
  HostKeyOffer,
  Machine,
  MachineDescription,
  MachineAdeaAction,
  MachineAdeaService,
  MachineAdeaStep,
  MachineDirection,
  MachineGitStatus,
  MachineKind,
  MachineRoot,
  NearbyMachine,
  NearbyMachines,
  PeerMachine,
  SshConfigHost,
} from '@adea-ai/types/dev-runtime'
import { createSignal, onCleanup } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import { createMachineStatusPoll, machineStatusFor } from './machine-status'
import { createShownResource, sameKey } from '../shown-resource'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'

export type MachineDraft = Readonly<{
  name: string
  /** A host name, an IP address or an alias from `~/.ssh/config`. */
  host: string
  /** Only when typed; otherwise the SSH config decides. */
  port?: number
  /** Only when typed; otherwise the SSH config decides. */
  user?: string
  identityFile?: string
  /** What the person calls it; the shell starts it as the host they picked. */
  nickname?: string
  kind?: MachineKind
  /** Which way control goes; an SSH machine is only ever controlled from here. */
  direction?: MachineDirection
}>

/** Which machine a description is for: an SSH machine by name, a paired one by id. */
export type MachineRef = Readonly<{ name: string }> | Readonly<{ directId: string }>

const MACHINE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * A machine name from what the person typed: an alias as it is, a host name's first label, an
 * address with its dots as dashes; made unique against the names already taken.
 */
export function machineNameFor(host: string, taken: readonly string[] = []): string {
  const base =
    (IPV4.test(host) || host.includes(':') ? host : (host.split('.')[0] ?? host))
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 32)
      .replace(/-+$/, '') || 'machine'
  if (!taken.includes(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const name = `${base.slice(0, 32 - String(suffix).length - 1)}-${suffix}`
    if (!taken.includes(name)) return name
  }
}

/**
 * Reads the add form: one host field that also takes `user@host` and `host:port`, and the
 * optional fields under More. Undefined when what was typed cannot be a machine.
 */
export function parseMachineInput(
  fields: Readonly<{
    host: string
    name?: string
    user?: string
    port?: string
    identityFile?: string
  }>,
  taken: readonly string[] = []
): MachineDraft | undefined {
  let host = fields.host.trim()
  let user = fields.user?.trim() || undefined
  let port = fields.port?.trim() || undefined
  const at = host.lastIndexOf('@')
  if (at > 0) {
    user ??= host.slice(0, at)
    host = host.slice(at + 1)
  }
  // host:port, but not a bare IPv6 address (which has several colons).
  const colon = /^([^:]+):(\d{1,5})$/.exec(host)
  if (colon) {
    host = colon[1]!
    port ??= colon[2]
  }
  if (!host) return undefined
  const parsedPort = port !== undefined ? Number(port) : undefined
  if (
    parsedPort !== undefined &&
    (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535)
  )
    return undefined
  const name = fields.name?.trim() || machineNameFor(host, taken)
  if (!MACHINE_NAME.test(name)) return undefined
  const identityFile = fields.identityFile?.trim() || undefined
  return {
    name,
    host,
    ...(user !== undefined ? { user } : {}),
    ...(parsedPort !== undefined ? { port: parsedPort } : {}),
    ...(identityFile !== undefined ? { identityFile } : {}),
  }
}

/** Whether the add field holds the pairing line `adea pair` prints, rather than a host. */
export function isPairInvite(text: string): boolean {
  return /^adea-pair:/i.test(text.trim())
}

/** The name a paired machine gets unless one is typed: its first address, as a host's would be. */
export function pairNameFor(invite: string, taken: readonly string[] = []): string {
  const first = /@([^,\s]+)/.exec(invite.trim())?.[1] ?? ''
  const host = first.replace(/^\[|\](?=:)|:\d+$/g, '').replace(/\]$/, '')
  return machineNameFor(host || 'machine', taken)
}

/** A one-time code as `adea pair` shows it: ten symbols, spaces and dashes allowed. */
export function isPairCode(text: string): boolean {
  return /^[0-9a-z]{10}$/i.test(text.replace(/[\s-]/g, ''))
}

/**
 * The pairing line for a machine seen nearby: the code its person read out, and the routes the
 * machine advertised. Pairing proves the code; the routes are only where to try.
 */
export function nearbyInvite(nearby: Pick<NearbyMachine, 'addresses'>, code: string): string {
  return `adea-pair:${code.trim().toUpperCase().replace(/\s+/g, '')}@${nearby.addresses.join(',')}`
}

/** Where the add flow is; the pane renders exactly one step. */
export type AddStep =
  | Readonly<{ step: 'idle' }>
  | Readonly<{ step: 'scanning'; draft: MachineDraft }>
  | Readonly<{ step: 'confirm'; draft: MachineDraft; offers: readonly HostKeyOffer[] }>
  | Readonly<{ step: 'adding'; draft: MachineDraft }>
  | Readonly<{ step: 'install'; draft: MachineDraft; why: string }>
  | Readonly<{ step: 'pairing'; name: string }>

const IDLE: AddStep = { step: 'idle' }

function typedError(error: unknown): DevError | undefined {
  return (error as { error?: DevError } | null)?.error
}

function failureMessage(error: unknown, fallback: string): string {
  const typed = typedError(error)
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

const hostBody = (draft: MachineDraft) => ({
  host: draft.host,
  ...(draft.user !== undefined ? { user: draft.user } : {}),
  ...(draft.port !== undefined ? { port: draft.port } : {}),
})

const draftBody = (draft: MachineDraft, extra: Record<string, unknown> = {}) => ({
  name: draft.name,
  ...hostBody(draft),
  ...(draft.identityFile ? { identityFile: draft.identityFile } : {}),
  ...(draft.nickname ? { nickname: draft.nickname } : {}),
  ...(draft.kind ? { kind: draft.kind } : {}),
  ...(draft.direction ? { direction: draft.direction } : {}),
  ...extra,
})

export function createMachinesController(readContext: DevUtilityContextReader) {
  const context = () => readContext()
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())
  const contextKey = () => {
    const current = context()
    return current.runtime.state().status === 'ready' && current.scope
      ? devUtilityContextKey(current)
      : undefined
  }

  const [tick, setTick] = createSignal(0)
  // Read by the double-submit guard right after an action in the same frame set it.
  const [busy, markBusy] = createCurrentSignal(false)
  const setBusy = keepFocusWhile(markBusy, () =>
    document.querySelector<HTMLElement>('[data-machines-add]')
  )
  const [actionError, setActionError] = createSignal<string | undefined>()
  const [add, setAddStep] = createSignal<AddStep>(IDLE)
  /** The hosts Add all still has to add, one at a time, after the one in progress. */
  let queued: MachineDraft[] = []
  /** What Add all could not add. The next host's start clears a message, so they are named last. */
  let failed: string[] = []
  let addingAll = false
  const setAdd = (step: AddStep) => {
    setAddStep(step)
    if (step.step !== 'idle') return
    const next = queued.shift()
    // A microtask, so the add that just ended has returned before the next one starts.
    if (next) {
      queueMicrotask(() => void startAdd(next))
      return
    }
    if (addingAll && failed.length > 0) setActionError(`Couldn't add ${failed.join(', ')}.`)
    addingAll = false
    failed = []
  }
  /** Ends an add that did not work. */
  const failAdd = (draft: MachineDraft) => {
    failed.push(draft.nickname ?? draft.name)
    setAdd(IDLE)
  }
  const [gitByRoot, setGitByRoot] = createSignal<Record<string, MachineGitStatus | string>>({})
  const refetchKey = () => {
    const key = contextKey()
    return key ? { key, tick: tick() } : undefined
  }
  const fenceFor = (key: string) => {
    const fence = fences.capture('scope')
    return fence && devUtilityContextKey(fence.context) === key ? fence : undefined
  }

  type ListRead<T> = Readonly<{
    contextKey: string | undefined
    items: readonly T[]
    failure?: string | undefined
  }>
  /**
   * What a failed read shows: the items last read in the same scope, and why the read failed. A
   * list this runtime does not have at all is empty without a failure.
   */
  const failedRead = <T>(
    previous: ListRead<T> | undefined,
    key: string,
    error: unknown,
    fallback: string
  ): ListRead<T> => ({
    contextKey: key,
    items: previous?.contextKey === key ? previous.items : [],
    failure:
      typedError(error)?.code === 'capability_unavailable' || isDevUtilityContextChanged(error)
        ? undefined
        : failureMessage(error, fallback),
  })

  const [machines] = createShownResource(
    refetchKey,
    async ({ key }, { value: previous }): Promise<ListRead<Machine> & { clientOnly?: boolean }> => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] }
      try {
        const startedAt = Date.now()
        const page = await readDevUtilityCommand<{ items: readonly Machine[] }>(
          fence,
          'dev.machine.list',
          {}
        )
        const scope = fence.context.scope
        if (scope && page) machineStatusFor(scope).observe(page.items, startedAt)
        return { contextKey: key, items: page?.items ?? [] }
      } catch (error) {
        const refusal = typedError(error)
        const clientOnly =
          refusal?.code === 'capability_unavailable' &&
          refusal.remediation?.action === RESTART_DESKTOP_IN_FULL_MODE
        if (clientOnly) return { contextKey: key, items: [], clientOnly }
        return failedRead(previous, key, error, "Couldn't read the machines.")
      }
    },
    sameKey
  )
  // The running client-only host refuses SSH roots and account peers. Read its mode
  // before scheduling them so neither request can block the Direct pairing controls.
  const fullModeRefetchKey = () => {
    const request = refetchKey()
    const listed = machines.latest
    return request && listed?.contextKey === request.key && !listed.clientOnly ? request : undefined
  }
  const [roots] = createShownResource(
    fullModeRefetchKey,
    async ({ key }, { value: previous }): Promise<ListRead<MachineRoot>> => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] }
      try {
        const page = await readDevUtilityCommand<{ items: readonly MachineRoot[] }>(
          fence,
          'dev.machine.roots',
          {}
        )
        return { contextKey: key, items: page?.items ?? [] }
      } catch (error) {
        return failedRead(previous, key, error, "Couldn't read the allowed folders.")
      }
    },
    sameKey
  )

  const [direct] = createShownResource(
    refetchKey,
    async ({ key }, { value: previous }): Promise<ListRead<DirectMachine>> => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] }
      try {
        const page = await readDevUtilityCommand<{ items: readonly DirectMachine[] }>(
          fence,
          'dev.machine.directList',
          {}
        )
        return { contextKey: key, items: page?.items ?? [] }
      } catch (error) {
        return failedRead(previous, key, error, "Couldn't read the paired machines.")
      }
    },
    sameKey
  )

  // The person's account machines, for the directory (adea#331); direct ones come from directList.
  const [peers] = createShownResource(
    fullModeRefetchKey,
    async ({ key }, { value: previous }): Promise<ListRead<PeerMachine>> => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] }
      try {
        const page = await readDevUtilityCommand<{ items: readonly PeerMachine[] }>(
          fence,
          'dev.peer.list',
          {}
        )
        return { contextKey: key, items: page?.items ?? [] }
      } catch (error) {
        return failedRead(previous, key, error, "Couldn't read the machines on your account.")
      }
    },
    sameKey
  )
  const currentPeers = (): readonly PeerMachine[] =>
    peers()?.contextKey === contextKey() ? (peers()?.items ?? []) : []

  const currentDirect = (): readonly DirectMachine[] =>
    direct()?.contextKey === contextKey() ? (direct()?.items ?? []) : []
  // Each machine's state is the one every surface shows (machine-status.ts, adea#341).
  const currentMachines = (): readonly Machine[] => {
    if (machines()?.contextKey !== contextKey()) return []
    const items = machines()?.items ?? []
    const scope = context().scope
    if (!scope) return items
    const status = machineStatusFor(scope)
    return items.map((machine) => {
      const state = status.connectionOf(machine.name)
      return state === undefined || state === machine.state ? machine : { ...machine, state }
    })
  }
  // While Settings lists a machine, its state is read every few seconds.
  createMachineStatusPoll({
    scope: () => (contextKey() ? context().scope : undefined),
    active: () => (machines()?.items.length ?? 0) > 0,
    read: async () => {
      const fence = fences.capture('scope')
      if (!fence) return undefined
      try {
        const page = await readDevUtilityCommand<{ items: readonly Machine[] }>(
          fence,
          'dev.machine.list',
          {}
        )
        return page?.items
      } catch {
        return undefined
      }
    },
  })
  const currentRoots = (): readonly MachineRoot[] =>
    roots()?.contextKey === contextKey() ? (roots()?.items ?? []) : []
  const currentMachineRead = () => {
    const result = machines()
    return result?.contextKey === contextKey() ? result : undefined
  }

  async function perform<T>(
    action: (fence: NonNullable<ReturnType<typeof fences.capture>>) => Promise<T>,
    fallback: string
  ): Promise<T | undefined> {
    const fence = fences.capture('scope')
    if (!fence || busy()) return undefined
    setBusy(true)
    setActionError(undefined)
    try {
      const result = await action(fence)
      setTick((value) => value + 1)
      return result
    } catch (error) {
      if (!isDevUtilityContextChanged(error)) setActionError(failureMessage(error, fallback))
      return undefined
    } finally {
      setBusy(false)
    }
  }

  const send = <T>(
    fence: NonNullable<ReturnType<typeof fences.capture>>,
    operation: Parameters<typeof executeDevUtilityCommand>[1],
    body: Record<string, unknown>
  ) => executeDevUtilityCommand<T>(fence, operation, body)

  // Questions ssh asks while dialing (a password, a key passphrase, a one-time code). They come
  // from Core's dials, not from a reply, so they are read on a timer: every second while
  // something is being connected or a question is open, otherwise every five. A question waits
  // two minutes on the shell side, so this never makes one time out.
  const [prompts, setPrompts] = createSignal<readonly AskpassPrompt[]>([])
  const loadPrompts = async () => {
    const fence = fences.capture('scope')
    if (!fence) return
    try {
      const page = await readDevUtilityCommand<{ items: readonly AskpassPrompt[] }>(
        fence,
        'dev.machine.askpassList',
        {}
      )
      setPrompts(page?.items ?? [])
    } catch {
      // A host without askpass has no questions to show.
      setPrompts([])
    }
  }
  const dialing = () =>
    busy() ||
    add().step !== 'idle' ||
    prompts().length > 0 ||
    currentMachines().some((machine) => machine.state === 'connecting')
  let promptTicks = 0
  const promptTimer = setInterval(() => {
    promptTicks += 1
    if (dialing() || promptTicks % 5 === 0) void loadPrompts()
  }, 1_000)
  onCleanup(() => clearInterval(promptTimer))
  /**
   * Hands the person's answer (or a cancel, `undefined`) to the ssh that asked. Not an action:
   * it must go through while the add that is waiting on it holds the busy flag.
   */
  const answerPrompt = async (id: string, secret: string | undefined) => {
    const fence = fences.capture('scope')
    if (!fence) return
    setPrompts((list) => list.filter((prompt) => prompt.id !== id))
    try {
      await send(fence, 'dev.machine.askpassAnswer', secret === undefined ? { id } : { id, secret })
    } catch (error) {
      // A question that ended meanwhile (answered elsewhere, or timed out) needs no notice.
      if (!isDevUtilityContextChanged(error) && typedError(error)?.code !== 'not_found')
        setActionError(failureMessage(error, "Couldn't send that answer."))
    }
    void loadPrompts()
  }

  const [configHosts, setConfigHosts] = createSignal<readonly SshConfigHost[]>([])
  /** The machines the person's SSH config names, to suggest while they type; nothing is connected. */
  const loadConfigHosts = async () => {
    const fence = fences.capture('scope')
    if (!fence) return
    try {
      const page = await readDevUtilityCommand<{ items: readonly SshConfigHost[] }>(
        fence,
        'dev.machine.sshHosts',
        {}
      )
      setConfigHosts(page?.items ?? [])
    } catch {
      // No suggestions is fine: a typed host still works.
      setConfigHosts([])
    }
  }

  /**
   * Step 1: a host the person's own known_hosts trusts is added at once. Any other host is asked
   * for its keys, which are shown; nothing is trusted yet.
   */
  const startAdd = async (draft: MachineDraft) => {
    setAdd({ step: 'scanning', draft })
    let alreadyTrusted = false
    const offers = await perform(async (fence) => {
      try {
        await send(fence, 'dev.machine.trustKnownHost', hostBody(draft))
        alreadyTrusted = true
        return []
      } catch (error) {
        if (typedError(error)?.code !== 'remote_host_untrusted') throw error
      }
      return (
        await send<{ items: readonly HostKeyOffer[] }>(
          fence,
          'dev.machine.scanHostKeys',
          hostBody(draft)
        )
      ).items
    }, "Couldn't reach that machine to read its host key.")
    if (alreadyTrusted) {
      await addMachine(draft, false)
      return
    }
    if (!offers || offers.length === 0) {
      if (offers && offers.length === 0) setActionError('That machine offered no host key.')
      failAdd(draft)
      return
    }
    setAdd({ step: 'confirm', draft, offers })
  }

  const addMachine = async (draft: MachineDraft, install: boolean) => {
    setAdd({ step: 'adding', draft })
    let missingCore: string | undefined
    const machine = await perform(async (live) => {
      try {
        return await send<Machine>(
          live,
          'dev.machine.add',
          draftBody(draft, install ? { install: true } : {})
        )
      } catch (error) {
        // Core is not on the machine: ask before changing it.
        if (!install && typedError(error)?.code === 'capability_unavailable') {
          // Core's reason names the whole ssh command it ran; the person knows the host by name.
          missingCore = `Herdr Core isn't installed on ${draft.host}.`
          return undefined
        }
        throw error
      }
    }, "Couldn't add that machine.")
    if (missingCore !== undefined) {
      setAdd({ step: 'install', draft, why: missingCore })
      return
    }
    if (machine) setAdd(IDLE)
    else failAdd(draft)
    return machine
  }

  /** Step 2: the person approved exactly this fingerprint; trust it, then add. */
  const approveHostKey = async (draft: MachineDraft, offer: HostKeyOffer) => {
    const trusted = await perform(
      (fence) =>
        send(fence, 'dev.machine.trustHostKey', {
          host: offer.host,
          port: offer.port,
          fingerprint: offer.fingerprint,
        }),
      "Couldn't trust that host key."
    )
    if (!trusted) {
      failAdd(draft)
      return
    }
    await addMachine(draft, false)
  }

  const cancelAdd = () => {
    queued = []
    setActionError(undefined)
    setAdd(IDLE)
  }

  /**
   * Adds each host in turn. A host the person already trusts connects at once; any other stops at
   * its fingerprint as a single add does, and Cancel there stops the rest.
   */
  const addAll = async (drafts: readonly MachineDraft[]) => {
    if (drafts.length === 0 || add().step !== 'idle' || busy()) return
    queued = drafts.slice(1)
    addingAll = drafts.length > 1
    await startAdd(drafts[0]!)
  }

  /**
   * Sets the person's nickname or kind for a listed machine, on each way into it: an SSH machine
   * and its direct pairing each keep a description, and the directory shows one of them.
   */
  const describe = (
    refs: readonly MachineRef[],
    patch: Pick<MachineDescription, 'nickname' | 'kind'>
  ) =>
    perform(async (fence) => {
      for (const ref of refs)
        await send<MachineDescription>(fence, 'dev.machine.describe', {
          ...ref,
          ...(patch.nickname !== undefined ? { nickname: patch.nickname } : {}),
          ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        })
      return true
    }, "Couldn't save that.")

  const reconnect = (name: string) =>
    perform((fence) => send(fence, 'dev.machine.reconnect', { name }), "Couldn't reconnect.")

  const remove = (name: string) =>
    perform(async (fence) => {
      await send(fence, 'dev.machine.remove', { name })
      setGitByRoot({})
    }, "Couldn't remove that machine.")

  const addRoot = (machine: string, path: string, label?: string) =>
    perform(
      (fence) =>
        send<MachineRoot>(fence, 'dev.machine.rootAdd', {
          machine,
          path,
          ...(label ? { label } : {}),
        }),
      "Couldn't approve that folder."
    )

  const removeRoot = (rootId: string) =>
    perform(
      (fence) => send(fence, 'dev.machine.rootRemove', { rootId }),
      "Couldn't remove that folder."
    )

  /** Pairs from the line `adea pair` printed on the machine; the shell keeps the keys. */
  const pairDirect = async (
    invite: string,
    name: string,
    options: Readonly<{ direction?: MachineDirection; kind?: MachineKind }> = {}
  ) => {
    setAdd({ step: 'pairing', name })
    const paired = await perform(
      (fence) =>
        send<DirectMachine>(fence, 'dev.machine.directPair', {
          invite,
          name,
          ...(options.direction ? { direction: options.direction } : {}),
          ...(options.kind ? { kind: options.kind } : {}),
        }),
      "Couldn't pair with that machine."
    )
    setAdd(IDLE)
    return paired
  }

  const checkDirect = (id: string) =>
    perform(
      (fence) => send<DirectMachine>(fence, 'dev.machine.directCheck', { id }),
      "Couldn't reach that machine."
    )

  const removeDirect = (id: string) =>
    perform(
      (fence) => send<DirectMachine>(fence, 'dev.machine.directRemove', { id }),
      "Couldn't remove that machine."
    )

  /** Runs agent turns on this paired machine; `undefined` runs them on this Mac again. */
  const useDirect = (id: string | undefined) =>
    perform(
      (fence) =>
        send<{ items: readonly DirectMachine[] }>(
          fence,
          'dev.machine.directUse',
          id === undefined ? {} : { id }
        ),
      "Couldn't change where agents run."
    )

  // Machines advertising on the LAN, read while something on screen asks for them. The shell
  // browses only while it is asked and stops a minute after, so nothing multicasts in the
  // background (lan-discovery.ts).
  const [nearby, setNearby] = createSignal<NearbyMachines | undefined>()
  let nearbyWatchers = 0
  let nearbyTimer: ReturnType<typeof setInterval> | undefined
  const loadNearby = async () => {
    const fence = fences.capture('scope')
    if (!fence) return
    try {
      setNearby(await readDevUtilityCommand<NearbyMachines>(fence, 'dev.machine.nearby', {}))
    } catch (error) {
      if (isDevUtilityContextChanged(error)) return
      setNearby({
        status: 'unavailable',
        reason: failureMessage(error, 'Local discovery is not available here.'),
        items: [],
        observedAt: new Date().toISOString(),
      })
    }
  }
  /** Reads nearby machines until the returned stop is called. */
  const watchNearby = () => {
    nearbyWatchers += 1
    if (nearbyWatchers === 1) {
      void loadNearby()
      nearbyTimer = setInterval(() => void loadNearby(), 3_000)
    }
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      nearbyWatchers -= 1
      if (nearbyWatchers === 0 && nearbyTimer !== undefined) {
        clearInterval(nearbyTimer)
        nearbyTimer = undefined
      }
    }
  }
  onCleanup(() => {
    if (nearbyTimer !== undefined) clearInterval(nearbyTimer)
  })

  /**
   * Pairs a machine seen nearby with the code shown on it. Seeing it trusted nothing: the code
   * proves the pairing, and a machine whose key does not match the code it advertised is
   * unpaired again at once.
   */
  const pairNearby = async (
    machine: NearbyMachine,
    code: string,
    name: string,
    options: Readonly<{ direction?: MachineDirection; kind?: MachineKind }> = {}
  ) => {
    if (!isPairCode(code)) {
      setActionError('Type the code shown on that machine.')
      return undefined
    }
    const paired = await pairDirect(nearbyInvite(machine, code), name, options)
    if (!paired) return undefined
    if (paired.machineCode !== machine.machineCode) {
      await removeDirect(paired.id)
      setActionError(`The machine that answered is not ${machine.label}. Nothing was added.`)
      return undefined
    }
    void loadNearby()
    return paired
  }

  /** Reads the account machines again, asking each one (Reconnect on an account machine). */
  const refreshPeers = async () => {
    const fence = fences.capture('scope')
    if (!fence) return
    try {
      await readDevUtilityCommand(fence, 'dev.peer.list', { refresh: true })
    } catch {
      // The list read next shows whatever is known.
    }
    setTick((value) => value + 1)
  }

  /** A read-only look at a root's git state, proven on the machine. */
  const checkGit = async (rootId: string) => {
    const fence = fences.capture('scope')
    if (!fence) return
    try {
      const status = await send<MachineGitStatus>(fence, 'dev.machine.gitStatus', { rootId })
      setGitByRoot((previous) => ({ ...previous, [rootId]: status }))
    } catch (error) {
      if (isDevUtilityContextChanged(error)) return
      setGitByRoot((previous) => ({
        ...previous,
        [rootId]: failureMessage(error, "Couldn't read git status."),
      }))
    }
  }

  /** One step of setting Adea up on an SSH machine; throws the refusal for the dialog to show. */
  const adeaSetup = (body: Record<string, unknown>) =>
    executeDevUtilityCommand<MachineAdeaStep>(
      fences.capture('scope'),
      'dev.machine.adeaSetup',
      body
    )

  /** Start, stop, restart, update or read the logs of Adea on an SSH machine, over SSH. */
  const adeaService = (machine: string, action: MachineAdeaAction) =>
    executeDevUtilityCommand<MachineAdeaService>(
      fences.capture('scope'),
      'dev.machine.adeaService',
      { machine, action }
    )

  return {
    adeaSetup,
    adeaService,
    /** Reads every machine list again (after Adea was set up on one: it has a new route). */
    reload: () => setTick((value) => value + 1),
    machines: currentMachines,
    direct: currentDirect,
    peers: currentPeers,
    nearby,
    watchNearby,
    pairNearby,
    refreshPeers,
    roots: currentRoots,
    readError: () =>
      [machines(), direct(), roots(), peers()].find(
        (read) => read?.failure !== undefined && read.contextKey === contextKey()
      )?.failure,
    clientOnly: () => currentMachineRead()?.clientOnly === true,
    busy,
    actionError,
    add,
    configHosts,
    loadConfigHosts,
    prompts,
    loadPrompts,
    answerPrompt,
    gitStatus: (rootId: string) => gitByRoot()[rootId],
    startAdd,
    addAll,
    describe,
    approveHostKey,
    installAndAdd: (draft: MachineDraft) => addMachine(draft, true),
    cancelAdd,
    reconnect,
    remove,
    addRoot,
    removeRoot,
    checkGit,
    pairDirect,
    checkDirect,
    removeDirect,
    useDirect,
  }
}
