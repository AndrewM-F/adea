/*
 * The Machines section's reads and actions, kept apart from the rendering so
 * the flow is testable without a DOM. Trust is the person's: adding a machine
 * is scan, then show the fingerprint, then trust exactly that fingerprint, then
 * add. Installing Core on a machine changes that machine, so it is its own step
 * after the add reports Core missing, never a default. Nothing here is a
 * command line or a raw Core call: every action is a typed dev.machine.*
 * operation the runtime authorizes.
 */
import type {
  DevError,
  HostKeyOffer,
  Machine,
  MachineGitStatus,
  MachineRoot,
} from '@adea-ai/types/dev-runtime'
import { createSignal, onCleanup } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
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
  host: string
  port?: number
  user: string
  identityFile?: string
}>

/** Where the add flow is; the pane renders exactly one step. */
export type AddStep =
  | Readonly<{ step: 'idle' }>
  | Readonly<{ step: 'scanning'; draft: MachineDraft }>
  | Readonly<{ step: 'confirm'; draft: MachineDraft; offers: readonly HostKeyOffer[] }>
  | Readonly<{ step: 'adding'; draft: MachineDraft }>
  | Readonly<{ step: 'install'; draft: MachineDraft; why: string }>

const IDLE: AddStep = { step: 'idle' }

function typedError(error: unknown): DevError | undefined {
  return (error as { error?: DevError } | null)?.error
}

function failureMessage(error: unknown, fallback: string): string {
  const typed = typedError(error)
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

const draftBody = (draft: MachineDraft, extra: Record<string, unknown> = {}) => ({
  name: draft.name,
  host: draft.host,
  user: draft.user,
  ...(draft.port !== undefined ? { port: draft.port } : {}),
  ...(draft.identityFile ? { identityFile: draft.identityFile } : {}),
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
  const [busy, setBusy] = createCurrentSignal(false)
  const [actionError, setActionError] = createSignal<string | undefined>()
  const [add, setAdd] = createSignal<AddStep>(IDLE)
  const [gitByRoot, setGitByRoot] = createSignal<Record<string, MachineGitStatus | string>>({})
  const refetchKey = () => {
    const key = contextKey()
    return key ? { key, tick: tick() } : undefined
  }
  const fenceFor = (key: string) => {
    const fence = fences.capture('scope')
    return fence && devUtilityContextKey(fence.context) === key ? fence : undefined
  }

  const [machines] = createShownResource(
    refetchKey,
    async ({ key }) => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] as readonly Machine[] }
      try {
        const page = await readDevUtilityCommand<{ items: readonly Machine[] }>(
          fence,
          'dev.machine.list',
          {}
        )
        return { contextKey: key, items: page?.items ?? [] }
      } catch (error) {
        // A host without machine support says so once; the rest of the pane stays usable.
        return {
          contextKey: key,
          items: [] as readonly Machine[],
          failure: failureMessage(error, "Couldn't read the machines."),
        }
      }
    },
    sameKey
  )
  const [roots] = createShownResource(
    refetchKey,
    async ({ key }) => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] as readonly MachineRoot[] }
      try {
        const page = await readDevUtilityCommand<{ items: readonly MachineRoot[] }>(
          fence,
          'dev.machine.roots',
          {}
        )
        return { contextKey: key, items: page?.items ?? [] }
      } catch {
        return { contextKey: key, items: [] as readonly MachineRoot[] }
      }
    },
    sameKey
  )

  const currentMachines = (): readonly Machine[] =>
    machines()?.contextKey === contextKey() ? (machines()?.items ?? []) : []
  const currentRoots = (): readonly MachineRoot[] =>
    roots()?.contextKey === contextKey() ? (roots()?.items ?? []) : []
  const readError = (): string | undefined => {
    const result = machines() as { contextKey?: string; failure?: string } | undefined
    return result?.contextKey === contextKey() ? result?.failure : undefined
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

  /** Step 1: ask the machine for its host keys and show them; nothing is trusted yet. */
  const startAdd = async (draft: MachineDraft) => {
    setAdd({ step: 'scanning', draft })
    const offers = await perform(
      async (fence) =>
        (
          await send<{ items: readonly HostKeyOffer[] }>(fence, 'dev.machine.scanHostKeys', {
            host: draft.host,
            ...(draft.port !== undefined ? { port: draft.port } : {}),
          })
        ).items,
      "Couldn't reach that machine to read its host key."
    )
    if (!offers || offers.length === 0) {
      if (offers && offers.length === 0) setActionError('That machine offered no host key.')
      setAdd(IDLE)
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
          missingCore = failureMessage(error, 'Herdr Core is not installed on that machine.')
          return undefined
        }
        throw error
      }
    }, "Couldn't add that machine.")
    if (missingCore !== undefined) {
      setAdd({ step: 'install', draft, why: missingCore })
      return
    }
    setAdd(IDLE)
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
      setAdd(IDLE)
      return
    }
    await addMachine(draft, false)
  }

  const cancelAdd = () => {
    setAdd(IDLE)
    setActionError(undefined)
  }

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

  return {
    machines: currentMachines,
    roots: currentRoots,
    readError,
    busy,
    actionError,
    add,
    gitStatus: (rootId: string) => gitByRoot()[rootId],
    startAdd,
    approveHostKey,
    installAndAdd: (draft: MachineDraft) => addMachine(draft, true),
    cancelAdd,
    reconnect,
    remove,
    addRoot,
    removeRoot,
    checkGit,
  }
}
