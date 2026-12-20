// Turns a saved provider key into usable models on the workspace's machine: registers the key's
// model connection, moves saved model defaults off any connection the new one replaces, gives a
// workspace without a lead its first model, and only then revokes connections nothing uses.
//
// Picking another saved key of the provider runs the same setup for that key.
//
// Every step can be retried. The registration's idempotency key is derived from the key's id and
// revision, so the machine answers a repeat with the connection it already made (its connection
// ref is a hash of that idempotency key) instead of a duplicate. A failure says how far setup got,
// and an old connection is never revoked while a default still names it.
import type { ApiProviderKey } from '@adea-ai/api-client'
import {
  MODEL_READINESS_REASON_CODES,
  type ModelReadinessReasonCode,
} from '@adea-ai/api-client/model-projections'
import type {
  ApiModelChoice,
  ApiModelConnection,
  ApiModelConnectionsResponse,
  ApiModelDefaultsResponse,
  ApiModelDefaultsSetInput,
  ApiModelRole,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

import { piHostUnansweredText } from './pi-host-status'
import { providerConnections, startingModel } from './providers-model'

const ROLES: readonly ApiModelRole[] = ['lead', 'child', 'direct']
/** Saves retried after another writer moved the defaults' revision underneath this one. */
const DEFAULTS_ATTEMPTS = 3

/** The machine calls setup needs. Each throws when the machine refuses or cannot answer. */
export type ModelSetupPort = Readonly<{
  inventory: () => Promise<ApiModelConnectionsResponse>
  defaults: () => Promise<ApiModelDefaultsResponse>
  register: (input: {
    credentialRef: string
    credentialRevision: number
    idempotencyKey: string
  }) => Promise<ApiModelConnection>
  revoke: (connection: ApiModelConnection, idempotencyKey: string) => Promise<unknown>
  saveDefaults: (input: ApiModelDefaultsSetInput) => Promise<unknown>
  requestId: () => string
}>

export type ModelSetupResult =
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{
      kind: 'ready'
      connection: ApiModelConnection
      /** The model the lead now starts on, when this setup chose it. */
      leadModel?: string
      /** The workspace still has no lead model: setup would have had to guess, so the person picks. */
      chooseLead?: true
      /** Roles whose saved default moved from a replaced connection to the new one. */
      moved: readonly ApiModelRole[]
      /** Replaced connections left in place: still named by a default, or refused revocation. */
      kept: number
    }>

export type ModelSetupStage = 'inventory' | 'register' | 'defaults'

/**
 * Setup stopped at `stage`; `connection` is set when the registration itself succeeded. `reason` is
 * the machine's readiness reason for the refusal, when it gave one (a provider that refused the key,
 * a key that changed, a provider it could not reach), so the notice can say what to do. `hostDown`
 * says, in words, why this computer's Pi host did not answer, when that is why setup stopped.
 */
export class ModelSetupError extends Error {
  readonly hostDown: string | undefined
  constructor(
    readonly stage: ModelSetupStage,
    readonly connection?: ApiModelConnection,
    readonly reason?: Exclude<ModelReadinessReasonCode, 'READY'>,
    cause?: unknown
  ) {
    super(`model setup failed at ${stage}${reason ? ` (${reason})` : ''}`)
    this.name = 'ModelSetupError'
    this.hostDown = piHostUnansweredText(cause)
  }
}

/**
 * The machine's readiness reason carried by a refusal; undefined for anything else. A Pi host that
 * did not answer at all gave no reason of its own: its models' readiness is READINESS_UNAVAILABLE.
 */
export function refusalReason(
  error: unknown
): Exclude<ModelReadinessReasonCode, 'READY'> | undefined {
  if (!(error instanceof Error)) return undefined
  if (piHostUnansweredText(error)) return 'READINESS_UNAVAILABLE'
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' &&
    code !== 'READY' &&
    MODEL_READINESS_REASON_CODES.includes(code as ModelReadinessReasonCode)
    ? (code as Exclude<ModelReadinessReasonCode, 'READY'>)
    : undefined
}

/** The same registration for the same key revision, however many times it is attempted. */
export function registrationKey(key: Pick<ApiProviderKey, 'credentialId' | 'revision'>): string {
  return `model-connection.${key.credentialId}.r${key.revision}`
}

/**
 * Defaults with every role that names one of `from` moved to `to`, keeping each role's model and
 * leaving other roles as saved. Undefined when no role names a replaced connection.
 */
export function migratedDefaults(
  saved: ApiWorkspaceModelDefaults | null | undefined,
  from: ReadonlySet<string>,
  to: string
): { choices: Partial<Record<ApiModelRole, ApiModelChoice>>; moved: ApiModelRole[] } | undefined {
  if (!saved) return undefined
  const choices: Partial<Record<ApiModelRole, ApiModelChoice>> = {}
  const moved: ApiModelRole[] = []
  for (const role of ROLES) {
    const choice = saved[role]
    if (!choice) continue
    if (from.has(choice.connectionRef)) {
      choices[role] = { connectionRef: to, providerModel: choice.providerModel }
      moved.push(role)
    } else choices[role] = choice
  }
  return moved.length > 0 ? { choices, moved } : undefined
}

/**
 * Whether a saved key still needs Set up models, read from the machine's own state so it holds
 * after Settings is reopened or the app restarts:
 *
 * - the provider has no active model connection;
 * - an active connection of the provider belongs to an earlier revision of the key (the machine
 *   reports CREDENTIAL_REVISION_CHANGED), so a replacement did not finish registering, moving
 *   defaults or revoking the old connection;
 * - a saved default names a connection of the provider that is no longer active.
 *
 * Other readiness reasons (an unreachable provider, a quota) are not setup problems.
 */
export function providerSetupNeeded(
  key: Pick<ApiProviderKey, 'provider'>,
  connections: readonly ApiModelConnection[],
  saved: ApiWorkspaceModelDefaults | null | undefined
): boolean {
  const own = connections.filter((item) => item.provider === key.provider)
  const active = own.filter((item) => item.status === 'active')
  if (active.length === 0) return true
  if (
    active.some((item) =>
      item.models.some((model) => model.readiness.reasonCode === 'CREDENTIAL_REVISION_CHANGED')
    )
  )
    return true
  const activeRefs = new Set(active.map((item) => item.connectionRef))
  const ownRefs = new Set(own.map((item) => item.connectionRef))
  return ROLES.some((role) => {
    const ref = saved?.[role]?.connectionRef
    return ref !== undefined && ownRefs.has(ref) && !activeRefs.has(ref)
  })
}

/**
 * Whether the workspace has no lead model while this provider has a ready one: a setup that
 * registered the connection but stopped before choosing the lead (or ran before setup chose one)
 * left Octy with nothing to run on. Providers offers Set up models for it, which chooses the lead.
 */
export function providerLeadMissing(
  key: Pick<ApiProviderKey, 'provider'>,
  connections: readonly ApiModelConnection[],
  saved: ApiWorkspaceModelDefaults | null | undefined
): boolean {
  if (saved?.lead) return false
  return connections.some(
    (item) =>
      item.provider === key.provider &&
      item.status === 'active' &&
      item.models.some((model) => model.readiness.ready)
  )
}

/** The machine refused a registration's replay: the connection it names was revoked. */
function selectionChanged(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'SELECTION_CHANGED' || error.message.includes('SELECTION_CHANGED')
}

/** The connection refs saved defaults name. */
function referencedConnections(saved: ApiWorkspaceModelDefaults | null | undefined): Set<string> {
  return new Set(ROLES.flatMap((role) => (saved?.[role] ? [saved[role]!.connectionRef] : [])))
}

async function step<T>(
  stage: ModelSetupStage,
  run: () => Promise<T>,
  connection?: ApiModelConnection
) {
  try {
    return await run()
  } catch (error) {
    throw new ModelSetupError(stage, connection, refusalReason(error), error)
  }
}

/** Reads of the inventory after a registration, before setup gives up on choosing the lead. */
const FRESH_INVENTORY_ATTEMPTS = 3
const FRESH_INVENTORY_BACKOFF_MS = 400

/**
 * The inventory with the new connection's models, to choose the lead from. The read right after
 * a registration can miss (the machine is still answering the reads the registration set off), and
 * the connection is already made by then, so it is read again a few times before setup stops.
 */
async function freshInventory(port: ModelSetupPort, connection: ApiModelConnection) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await port.inventory()
    } catch (error) {
      if (attempt >= FRESH_INVENTORY_ATTEMPTS)
        throw new ModelSetupError('inventory', connection, refusalReason(error), error)
      await new Promise((resolve) => setTimeout(resolve, FRESH_INVENTORY_BACKOFF_MS * attempt))
    }
  }
}

/**
 * Sets up the models of `key`. The new connection replaces the provider's other connections:
 * defaults naming them move to it first, then the active ones nothing names are revoked.
 */
export async function setUpProviderModels(
  port: ModelSetupPort,
  key: ApiProviderKey
): Promise<ModelSetupResult> {
  const inventory = await step('inventory', port.inventory)
  if (inventory.availability !== 'available' || !inventory.canManage) return { kind: 'unavailable' }

  const register = (idempotencyKey: string) =>
    port.register({
      credentialRef: key.credentialId,
      credentialRevision: key.revision,
      idempotencyKey,
    })
  // Switching back to a key whose connection a switch away revoked: the machine refuses the
  // stable key's replay (that connection is revoked), so this use registers a fresh connection.
  const connection = await step('register', () =>
    register(registrationKey(key)).catch((error: unknown) => {
      if (!selectionChanged(error)) throw error
      return register(`${registrationKey(key)}.${port.requestId()}`)
    })
  )
  const replaced = providerConnections(key.provider, inventory.connections).filter(
    (item) => item.connectionRef !== connection.connectionRef
  )
  // Defaults move off every other connection of this provider, revoked ones included, so a role
  // an earlier replacement left on a revoked connection is repaired too.
  const replacedRefs = new Set(
    inventory.connections
      .filter(
        (item) => item.provider === key.provider && item.connectionRef !== connection.connectionRef
      )
      .map((item) => item.connectionRef)
  )

  // Defaults: move roles off replaced connections and give a lead-less workspace its first model.
  // A save that loses a race re-reads the defaults and tries again on the new revision.
  let moved: ApiModelRole[] = []
  let leadModel: string | undefined
  let final: ApiWorkspaceModelDefaults | null = null
  for (let attempt = 1; ; attempt += 1) {
    const saved = (await step('defaults', port.defaults, connection)).defaults
    const migration = migratedDefaults(saved, replacedRefs, connection.connectionRef)
    let choices = migration?.choices
    let lead: ApiModelChoice | undefined
    if (!(choices?.lead ?? saved?.lead)) {
      const fresh = await freshInventory(port, connection)
      lead = startingModel(key.provider, fresh.connections)
      if (lead) {
        const base = choices ?? {
          ...(saved?.child ? { child: saved.child } : {}),
          ...(saved?.direct ? { direct: saved.direct } : {}),
        }
        choices = { ...base, lead, ...(base.child ? {} : { child: lead }) }
      }
    }
    if (!choices) {
      final = saved
      break
    }
    const revision = saved?.revision ?? 0
    try {
      await port.saveDefaults({
        ...choices,
        expectedRevision: revision,
        idempotencyKey: port.requestId(),
      })
      moved = migration?.moved ?? []
      leadModel = lead?.providerModel
      final = { revision: revision + 1, ...choices }
      break
    } catch (error) {
      // Only a moved revision is worth another try: anything else is a refusal.
      const now = await step('defaults', port.defaults, connection)
      if ((now.defaults?.revision ?? 0) === revision || attempt >= DEFAULTS_ATTEMPTS)
        throw new ModelSetupError('defaults', connection, refusalReason(error), error)
    }
  }

  // Revoke what nothing names any more; keep the rest rather than break a default.
  const inUse = referencedConnections(final)
  let kept = 0
  for (const item of replaced) {
    if (inUse.has(item.connectionRef)) {
      kept += 1
      continue
    }
    try {
      await port.revoke(item, port.requestId())
    } catch {
      kept += 1
    }
  }
  return {
    kind: 'ready',
    connection,
    moved,
    kept,
    ...(leadModel ? { leadModel } : {}),
    ...(final?.lead ? {} : { chooseLead: true as const }),
  }
}
