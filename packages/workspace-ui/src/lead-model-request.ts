import type { ApiRequestedRoleModelSelections } from '@adea-ai/api-client'
import type {
  AgentHqModelConnectionsClient,
  ApiModelChoice,
  ApiModelFundingSource,
} from '@adea-ai/api-client/model-connections'
import { leadDefaultChoice, leadEffortLevel, pickedModel } from './lead-model-state'
import { leadRequestedChoicesKey } from './request-id'

/**
 * The next lead turn's picks: its models, and the payer (funding source) it asks for. A payer is sent
 * with the message as `requestedPayer`; Adea refuses a preparation disclosing any other funding.
 */
export type LeadRequestedChoices = Readonly<{
  lead?: ApiModelChoice
  child?: ApiModelChoice
  payer?: ApiModelFundingSource
}>

type KeptRefs = Readonly<{ refs: ApiRequestedRoleModelSelections; choices: string }>

/**
 * The refs each recent message was sent with, by workspace and retry key. Outside any one resolver,
 * as the composer's keys are: a draft whose answer was lost can be sent again after its page was
 * left, and the server refuses that key with any other refs.
 */
const keptRefs = new WeakMap<AgentHqModelConnectionsClient, Map<string, KeptRefs>>()
const KEPT_REFS_LIMIT = 64

/** Resolve at save, retain the same refs across an ambiguous message retry, never infer authority. */
export function createLeadModelRequestResolver(client: AgentHqModelConnectionsClient) {
  let retained:
    | { workspaceId: string; key: string; refs: ApiRequestedRoleModelSelections; choices: string }
    | undefined
  const kept = keptRefs.get(client) ?? new Map<string, KeptRefs>()
  keptRefs.set(client, kept)
  /** The workspace default's lead choice, when one is configured and ready here. */
  const defaultLead = async (
    workspaceId: string,
    inventory: unknown
  ): Promise<Pick<LeadRequestedChoices, 'lead'>> => {
    const page = await client.getWorkspaceModelDefaults(workspaceId).catch(() => undefined)
    const lead =
      page?.availability === 'available' ? leadDefaultChoice(inventory, page.defaults) : null
    return lead ? { lead } : {}
  }
  return {
    reset() {
      retained = undefined
    },
    async resolve(
      workspaceId: string,
      key: string,
      choices: LeadRequestedChoices,
      current: () => boolean
    ) {
      // Asked with other choices than before (another payer, or the Agent's profile changed), it is
      // resolved again: a message that did not arrive goes with them, and the server refuses one
      // that did, which then counts as sent.
      if (
        retained?.workspaceId === workspaceId &&
        retained.key === key &&
        retained.choices === leadRequestedChoicesKey(choices)
      ) {
        if (!current()) throw new Error('Lead model scope changed')
        return retained.refs
      }
      const earlier = kept.get(`${workspaceId}:${key}`)
      if (earlier?.choices === leadRequestedChoicesKey(choices)) {
        if (!current()) throw new Error('Lead model scope changed')
        retained = { workspaceId, key, ...earlier }
        return earlier.refs
      }
      // A turn on "Default" with nothing to resolve (no default yet, models unreadable) is sent as
      // before, for the machine to answer; only an explicit pick fails the send.
      if (!choices.lead && !choices.child)
        return refsFor(workspaceId, key, choices, current).catch((error: unknown) => {
          if (error instanceof Error && error.message === 'Lead model scope changed') throw error
          return undefined
        })
      return refsFor(workspaceId, key, choices, current)
    },
  }

  async function refsFor(
    workspaceId: string,
    key: string,
    choices: LeadRequestedChoices,
    current: () => boolean
  ): Promise<ApiRequestedRoleModelSelections | undefined> {
    const inventory = await client.listModelConnections(workspaceId)
    if (!current()) throw new Error('Lead model scope changed')
    // "Default" is the workspace's configured lead model, asked for by name at a level it runs
    // at, exactly as a picked model is (lead-model-state `leadDefaultChoice`).
    // Only for a turn that picked nothing: a child-only pick never brings a lead with it.
    const asked: LeadRequestedChoices =
      choices.lead || choices.child ? choices : await defaultLead(workspaceId, inventory)
    if (!current()) throw new Error('Lead model scope changed')
    const roles = (['lead', 'child'] as const).filter((role) => asked[role])
    if (!roles.length) return undefined
    const refs: {
      lead?: { selectionRef: string; selectionRevision: number }
      child?: { selectionRef: string; selectionRevision: number }
    } = {}
    for (const role of roles) {
      const wanted = asked[role]!
      // A pick made before its provider's key was replaced runs on the connection that replaced it.
      const model = pickedModel(inventory, wanted)
      if (!model) throw new Error('Requested model unavailable')
      // The turn runs at a level its model offers: the one picked when the model runs at it,
      // else the level the Reasoning pill shows for it. A level the model lacks is never sent.
      const level = leadEffortLevel(model.thinkingLevels, wanted.thinkingLevel, undefined)
      const choice: ApiModelChoice = {
        connectionRef: model.choice.connectionRef,
        providerModel: model.choice.providerModel,
        ...(level ? { thinkingLevel: level } : {}),
      }
      const { selection } = await client.resolveWorkspaceModelSelection(workspaceId, {
        role,
        override: choice,
      })
      if (!current()) throw new Error('Lead model scope changed')
      if (
        !selection ||
        !/^msel_[a-f0-9]{32}$/.test(selection.selectionRef) ||
        !Number.isSafeInteger(selection.selectionRevision) ||
        selection.selectionRevision < 1 ||
        selection.connectionRef !== choice.connectionRef ||
        selection.providerModel !== choice.providerModel ||
        selection.thinkingLevel !== choice.thinkingLevel ||
        (['location', 'harness', 'harnessVersion', 'providerBinding'] as const).some(
          (field) => selection.target?.[field] !== inventory.target?.[field]
        )
      )
        throw new Error('Requested model response invalid')
      refs[role] = Object.freeze({
        selectionRef: selection.selectionRef,
        selectionRevision: selection.selectionRevision,
      })
    }
    retained = {
      workspaceId,
      key,
      refs: Object.freeze(refs),
      choices: leadRequestedChoicesKey(choices),
    }
    kept.set(`${workspaceId}:${key}`, { refs: retained.refs, choices: retained.choices })
    if (kept.size > KEPT_REFS_LIMIT) kept.delete(kept.keys().next().value!)
    return retained.refs
  }
}
