/*
 * Which machine a machine-change approval is for, by the name the person gave it (adea#448).
 *
 * The Pi host words the prompt ("Type into a terminal on a machine: …") without the name, and
 * proposes a standing rule scoped to the exact machine the action would run on (`machine:<id>`).
 * The name comes from the workspace's own paired machines, looked up by that id. It is never read
 * from the prompt, which can carry text the model wrote. With no known name the prompt stays as is.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

import { ruleProposalOf, type OctyRuleProposal } from './octy-rules-model'

/** The rule tool the Pi host gives every Dev operation Octy asks a machine for. */
const MACHINES_TOOL = 'octy-machines'
const MACHINE_SCOPE = 'machine:'
/** How the host ends the rule's label, and words the same action in the prompt. */
const RULE_ENDING = ' on this machine'
const GENERIC_ENDING = ' on a machine'
const NAME_MAX = 64

type NamedApproval = Readonly<{ prompt: string; proposal?: OctyRuleProposal }>

/** A machine's display name by its relay device id, in lower case as a rule scope carries it. */
export type MachineNames = ReadonlyMap<string, string>

export type MachineNamesClient = Partial<Pick<AgentHqApiClient, 'listRuntimeNodes'>>

/** The machine an approval's action runs on, or undefined when it is not a machine change. */
export function approvalMachineId(approval: NamedApproval): string | undefined {
  const { proposal } = approval
  if (proposal?.tool !== MACHINES_TOOL || !proposal.scope.startsWith(MACHINE_SCOPE)) return
  return proposal.scope.slice(MACHINE_SCOPE.length).toLowerCase() || undefined
}

/** The approvals with each machine change naming its machine, where the name is known. */
export function nameApprovalMachines<T extends NamedApproval>(
  approvals: readonly T[],
  names: MachineNames
): T[] {
  return approvals.map((approval) => {
    const machineId = approvalMachineId(approval)
    const name = machineId ? names.get(machineId) : undefined
    const label = approval.proposal?.label
    if (!name || !label?.endsWith(RULE_ENDING)) return approval
    // Only the host's own words at the start are replaced, never what Octy would type or save.
    const action = label.slice(0, -RULE_ENDING.length)
    const generic = `${action}${GENERIC_ENDING}`
    if (!approval.prompt.startsWith(generic)) return approval
    return { ...approval, prompt: `${action} on ${name}${approval.prompt.slice(generic.length)}` }
  })
}

/** The workspace's paired machines by relay device id. Names that cannot be read are no names. */
export async function readMachineNames(
  client: MachineNamesClient,
  workspaceId: string
): Promise<MachineNames> {
  const names = new Map<string, string>()
  try {
    const read = await client.listRuntimeNodes?.(workspaceId)
    for (const node of read?.nodes ?? []) {
      const deviceId = node.controlPlaneRuntimeNodeRefId
      const name = node.displayName.replace(/\s+/g, ' ').trim()
      if (!deviceId || !name || node.pairingState !== 'paired') continue
      names.set(
        deviceId.toLowerCase(),
        name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name
      )
    }
  } catch {
    // The prompts keep their generic words.
  }
  return names
}

/** The machine change an `approval.requested` event asks for, or undefined for any other event. */
function requestedChange(event: RuntimeEvent): NamedApproval | undefined {
  if (event.kind !== 'approval.requested') return undefined
  const payload = event.payload as Readonly<Record<string, unknown>> | null
  const proposal = ruleProposalOf(payload)
  return proposal && typeof payload?.prompt === 'string'
    ? { prompt: payload.prompt, proposal }
    : undefined
}

/** Each event as last named, so naming a turn's events again keeps the same objects. */
const namedEvents = new WeakMap<RuntimeEvent, Readonly<{ prompt: string; event: RuntimeEvent }>>()

/** A turn's events with each machine change naming its machine; the same list when none does. */
export function nameApprovalEvents(
  events: readonly RuntimeEvent[],
  names: MachineNames
): readonly RuntimeEvent[] {
  if (names.size === 0) return events
  let changed = false
  const named = events.map((event) => {
    const change = requestedChange(event)
    if (!change) return event
    const { prompt } = nameApprovalMachines([change], names)[0]!
    if (prompt === change.prompt) return event
    changed = true
    const known = namedEvents.get(event)
    if (known && known.prompt === prompt) return known.event
    const renamed = { ...event, payload: { ...(event.payload as object), prompt } } as RuntimeEvent
    namedEvents.set(event, { prompt, event: renamed })
    return renamed
  })
  return changed ? named : events
}

/**
 * A lead turn's events with its machine changes naming their machines, for the approval card and
 * the turn's transcript alike. The names are read only once such an approval is in the turn.
 */
export function useMachineNamedEvents(input: {
  client: () => MachineNamesClient
  workspaceId: () => string
  events: Accessor<readonly RuntimeEvent[]>
}): Accessor<readonly RuntimeEvent[]> {
  const [names, setNames] = createSignal<MachineNames>(new Map())
  const waiting = createMemo(() => {
    const ids = input.events().flatMap((event) => {
      const change = requestedChange(event)
      return (change && approvalMachineId(change)) ?? []
    })
    return ids.length > 0 ? JSON.stringify([input.workspaceId(), ...new Set(ids)]) : undefined
  })
  createEffect(
    () => (waiting() ? { client: input.client(), workspaceId: input.workspaceId() } : undefined),
    (read) => {
      if (!read) return
      let current = true
      void readMachineNames(read.client, read.workspaceId).then((next) => {
        if (current) setNames(next)
      })
      return () => {
        current = false
      }
    }
  )
  return createMemo(() => nameApprovalEvents(input.events(), names()))
}
