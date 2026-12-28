// The models of a Pi Roam, told as ADEA's own model calls tell a machine's: its list, the model new
// chats start with, and the one picked for a turn. So the pickers work the same on either engine.
//
// Only the model of subagents is kept, because Roam has no place for it. A connection's and a pick's
// ref are made from what they name, and a pick is found again among what Roam offers now, so a model
// that is gone is refused instead of replaced.
import { createHash } from 'node:crypto'

import { API_MODEL_THINKING_LEVELS } from '@adea-ai/api-client/model-connections'
import { MODEL_CONNECTION_MODELS_MAX } from '@adea-ai/api-client/model-projections'

import type { RoamModels } from '../../../../../packages/types/src/roam/sessions'
import type { RoamModel } from './roam-closed-session'

/** The model calls this answers. What a pick costs whom is asked with its turn. */
export const ROAM_MODEL_PATHS = {
  list: '/v1/model-connections/list',
  defaults: '/v1/model-connections/defaults/get',
  setDefaults: '/v1/model-connections/defaults/set',
  resolve: '/v1/model-connections/selection/resolve',
} as const

export type RoamModelsPort = Readonly<{
  /** Whether the workspace pays here. Then its models are the only ones. */
  paid: boolean
  call: (op: string, input: unknown) => Promise<unknown>
  /** The model that new sessions start with, or null. */
  standard: () => Promise<RoamModel | null>
  /** The model of subagents. Roam has no such choice, so it is kept beside the turns. */
  child: () => RoamModel | null
  setChild: (model: RoamModel | null) => void
}>
type Answer = Readonly<{ status: number; body: Record<string, unknown> }>
type Offered = Readonly<{ provider: RoamModels['providers'][number]; ref: string }>

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)
const connectionOf = (provider: string) => `mconn_${hash(['pi-roam', provider])}`
const pickOf = ({ provider, model, thinking }: RoamModel) =>
  `msel_${hash(['pi-roam', provider, model, thinking])}`
/** The names ADEA's model calls carry. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const PROVIDER_NAME = /^[a-z][a-z0-9.-]{0,127}$/

/** What names a provider's mark and heading: its name in the form the catalog's ids have. Its id in
 * Roam is a number of the person's own setup. */
function providerNameOf({ name }: RoamModels['providers'][number]): string {
  const fit = name.toLowerCase().replace(/[^a-z0-9.]+/g, '-')
  return PROVIDER_NAME.test(fit) ? fit : 'provider'
}

async function offeredBy(roam: RoamModelsPort): Promise<Offered[]> {
  const { providers = [] } = record(await roam.call('sessions.models', {})) as Partial<RoamModels>
  return providers
    .filter(({ paidBy }) => (paidBy === 'workspace') === roam.paid)
    .map((provider) => ({
      ref: connectionOf(provider.id),
      provider: {
        ...provider,
        models: provider.models
          .filter(({ id }) => MODEL_NAME.test(id))
          .slice(0, MODEL_CONNECTION_MODELS_MAX),
      },
    }))
}

/** The model a turn's pick names, or null when Roam does not offer it now. */
export async function pickedRoamModel(
  roam: RoamModelsPort,
  picked: unknown,
  role: 'lead' | 'child' = 'lead'
): Promise<RoamModel | null> {
  const { selectionRef } = record(record(picked)[role])
  if (typeof selectionRef !== 'string') return null
  for (const { provider } of await offeredBy(roam)) {
    if (!provider.available) continue
    for (const { id: model, reasoning } of provider.models)
      for (const thinking of API_MODEL_THINKING_LEVELS) {
        const each: RoamModel = { provider: provider.id, model, thinking }
        // A model that cannot think is never told to, whatever Roam's own setting for it says.
        if (pickOf(each) === selectionRef) return reasoning ? each : { ...each, thinking: 'off' }
      }
  }
  return null
}

const nameOf = ({ provider, model, thinking }: RoamModel) => ({ provider, model, thinking })
const same = (left: RoamModel, right: RoamModel | null) =>
  left.provider === right?.provider &&
  left.model === right.model &&
  left.thinking === right.thinking

/** The model a turn's subagents run on when it is another than their agent's: the one picked for
 * them, else the workspace's. Null leaves them on their agent's. */
export async function childRoamModel(
  roam: RoamModelsPort,
  picked: unknown
): Promise<RoamModel | null> {
  if (record(picked).child !== undefined) return pickedRoamModel(roam, picked, 'child')
  const child = roam.child()
  if (!child || same(child, await roam.standard())) return null
  // One that is not offered now is not shown as the workspace's either.
  const offered = await offeredBy(roam)
  return offered.some(
    ({ provider: { id, available, models } }) =>
      id === child.provider && available && models.some((one) => one.id === child.model)
  )
    ? child
    : null
}

const told = (data: Record<string, unknown>): Answer => ({ status: 200, body: data })
const refused = (status: number, code: string): Answer => ({ status, body: { code } })

/** Answers one of `ROAM_MODEL_PATHS`. */
export async function answerRoamModels(
  roam: RoamModelsPort,
  workspaceId: string,
  path: string,
  input: Record<string, unknown>
): Promise<Answer> {
  const offered = await offeredBy(roam)
  const fundingSource = roam.paid ? 'hq_managed' : 'byo_api'

  /** A choice as ADEA names it, when Roam offers it now. */
  const modelOf = (value: unknown): (RoamModel & { row: Offered }) | undefined => {
    const { connectionRef, providerModel, thinkingLevel } = record(value)
    const row = offered.find(({ ref }) => ref === connectionRef)
    const model = row?.provider.models.find(({ id }) => id === providerModel)
    if (!row?.provider.available || !model) return undefined
    const level = API_MODEL_THINKING_LEVELS.find((each) => each === thinkingLevel)
    if (thinkingLevel !== undefined && !level) return undefined
    const thinking = level ?? (model.reasoning ? 'medium' : 'off')
    return { provider: row.provider.id, model: model.id, thinking, row }
  }

  const choiceOf = (model: RoamModel | null) => {
    const row = model && offered.find(({ provider }) => provider.id === model.provider)
    const listed = row?.provider.models.find(({ id }) => id === model?.model)
    if (!model || !row || !listed) return undefined
    return {
      connectionRef: row.ref,
      providerModel: model.model,
      ...(listed.reasoning ? { thinkingLevel: model.thinking } : {}),
    }
  }
  const defaults = async () => {
    const model = await roam.standard()
    const lead = choiceOf(model)
    if (!lead) return null
    const kept = roam.child()
    const child = choiceOf(kept)
    return {
      workspaceId,
      // Roam counts no changes, so another model is another revision.
      revision: Number.parseInt(hash(child ? [model, kept] : model).slice(0, 8), 16) + 1,
      lead,
      ...(child ? { child } : {}),
    }
  }

  if (path === ROAM_MODEL_PATHS.list)
    return told({
      connections: offered.map(({ provider, ref }) => ({
        connection: {
          connectionRef: ref,
          workspaceId,
          revision: 1,
          provider: providerNameOf(provider),
          accountRef: 'pi-roam',
          authKind: 'api_key',
          fundingSource,
          status: 'active',
        },
        models: provider.models.map(({ id, reasoning }) => ({
          providerModel: id,
          readiness: provider.available
            ? { ready: true, reasonCode: 'READY' }
            : { ready: false, reasonCode: 'CREDENTIAL_MISSING' },
          ...(reasoning ? { thinkingLevels: API_MODEL_THINKING_LEVELS } : {}),
        })),
      })),
    })
  if (path === ROAM_MODEL_PATHS.defaults) return told({ defaults: await defaults() })
  if (path === ROAM_MODEL_PATHS.setDefaults) {
    // Where the workspace pays, its model is its own to set.
    if (roam.paid) return refused(403, 'PROVIDER_POLICY_DENIED')
    const chosen = modelOf(input.lead)
    if (!chosen) return refused(409, 'MODEL_UNAVAILABLE')
    if (((await defaults())?.revision ?? 0) !== input.expectedRevision)
      return refused(409, 'SELECTION_CHANGED')
    const child = input.child === undefined ? null : modelOf(input.child)
    if (child === undefined) return refused(409, 'MODEL_UNAVAILABLE')
    await roam.call('setup.setModel', nameOf(chosen))
    roam.setChild(child && nameOf(child))
    return told({ defaults: await defaults() })
  }
  const saved = input.override ? null : await defaults()
  const asked = input.override ?? ((input.role === 'child' && saved?.child) || saved?.lead)
  const model = modelOf(asked)
  if (!model) return refused(409, 'MODEL_UNAVAILABLE')
  const { thinkingLevel } = record(asked)
  return told({
    selection: {
      schemaVersion: 'model-selection/v1',
      workspaceId,
      selectionRef: pickOf(model),
      selectionRevision: 1,
      connectionRef: model.row.ref,
      provider: providerNameOf(model.row.provider),
      providerModel: model.model,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      authKind: 'api_key',
      fundingSource,
      ...record(input.target),
    },
  })
}
