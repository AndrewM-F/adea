// `adea model`, and the model setup `adea provider` runs after it saves a key.
//
// A provider key is only a credential: the Pi host runs Octy on a model connection registered from
// it, and on the workspace's default models. The desktop app's Settings › Providers registers the
// connection and picks the first lead model the moment a key is saved
// (workspace-ui/provider-model-setup.ts). A machine with no window has no Settings, so without this
// every turn on it stopped with PI_LEAD_MODEL_NOT_READY (MODEL_UNAVAILABLE). The CLI runs the same
// setup, over the same sealed relay calls, signed as this machine (the session `adea run` opens).
import type { ApiProviderKey } from '@adea-ai/api-client'
import type {
  AgentHqModelConnectionsClient,
  ApiModelChoice,
  ApiModelConnection,
  ApiModelRole,
} from '@adea-ai/api-client/model-connections'
import { createRelayModelConnections } from '@adea-ai/api-client/relay-model-connections'
import { randomBytes } from 'node:crypto'

import {
  setUpProviderModels,
  type ModelSetupPort,
} from '../../../../../packages/workspace-ui/src/provider-model-setup'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { processAlive, readServeStatus } from './state'

/**
 * The model calls of this machine's own Pi host. The relay projections are keyed by an Adea
 * workspace id; every call here names this same placeholder, since only this host is addressed.
 */
const HOST = 'this-machine'

const ROLES: readonly ApiModelRole[] = ['lead', 'child', 'direct']

const MODEL_USAGE = `adea model list
  adea model use <model>             run Octy on <model> (provider/model when two providers share it)`

export type ModelClientInput = Readonly<{
  dataDir: string
  store: VaultKeyStore
  fetchImpl?: typeof fetch
}>

/** Thrown when this machine's host cannot be reached for model calls; `message` is for the operator. */
export class ModelHostUnavailable extends Error {}

/** The model connections of the Pi host `adea serve` runs here, reached as this machine. */
export async function openHostModelConnections(
  input: ModelClientInput
): Promise<AgentHqModelConnectionsClient> {
  const serve = readServeStatus(input.dataDir)
  if (!serve || serve.status === 'stopped' || !processAlive(serve.pid))
    throw new ModelHostUnavailable('adea serve is not running: start it, then retry')
  if (!serve.hostWorkspaceId)
    throw new ModelHostUnavailable(
      'adea serve has not started a Pi host yet (or predates this command): restart it, then retry'
    )
  const { openRunDeviceSession, RunError } = await import('./run')
  try {
    const session = await openRunDeviceSession({
      dataDir: input.dataDir,
      store: input.store,
      hostOrigin: `http://127.0.0.1:${serve.hostPort}`,
      hostWorkspaceId: serve.hostWorkspaceId,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
    return createRelayModelConnections({
      call: session.call,
      workspaceId: session.workspaceId,
      adeaWorkspaceId: HOST,
      canManage: true,
    })
  } catch (error) {
    throw new ModelHostUnavailable(
      `this machine’s Pi agent could not be reached (${error instanceof RunError ? error.code : 'unavailable'})`
    )
  }
}

const requestId = () => `adea-cli-${randomBytes(12).toString('hex')}`

/**
 * Registers `key`'s models on the host and, when the workspace has no lead model yet, gives it the
 * provider's starting model, as Settings › Providers does. Returns the lines to show; never throws.
 */
export async function setUpKeyModels(
  client: AgentHqModelConnectionsClient,
  key: Pick<ApiProviderKey, 'credentialId' | 'provider' | 'revision'>
): Promise<Readonly<{ ok: boolean; lines: readonly string[] }>> {
  const port: ModelSetupPort = {
    inventory: () => client.listModelConnections(HOST),
    defaults: () => client.getWorkspaceModelDefaults(HOST),
    register: async (input) => (await client.createModelConnection(HOST, input)).connection,
    revoke: (connection, idempotencyKey) =>
      client.revokeModelConnection(HOST, {
        connectionRef: connection.connectionRef,
        expectedRevision: connection.revision,
        idempotencyKey,
      }),
    saveDefaults: (input) => client.setWorkspaceModelDefaults(HOST, input),
    requestId,
  }
  try {
    // Setup reads only the key's id, revision and provider.
    const result = await setUpProviderModels(port, key as ApiProviderKey)
    if (result.kind === 'unavailable')
      return {
        ok: false,
        lines: [
          'The key is saved, but its models could not be set up now: run adea provider setup <id> to try again.',
        ],
      }
    return {
      ok: true,
      lines: [
        result.leadModel
          ? `Octy runs on ${key.provider}/${result.leadModel}. Change it with adea model use <model>.`
          : result.chooseLead
            ? 'Pick the model Octy runs on: adea model list, then adea model use <model>.'
            : 'Its models are ready.',
      ],
    }
  } catch {
    return {
      ok: false,
      lines: [
        'The key is saved, but its models could not be set up now: run adea provider setup <id> to try again.',
      ],
    }
  }
}

type Ready = Readonly<{ connection: ApiModelConnection; providerModel: string }>

function readyModels(connections: readonly ApiModelConnection[]): Ready[] {
  const ready: Ready[] = []
  for (const connection of connections) {
    if (connection.status !== 'active') continue
    for (const model of connection.models) {
      if (model.readiness.ready) ready.push({ connection, providerModel: model.providerModel })
    }
  }
  return ready
}

/** `provider/model`, or a bare model when only one provider offers it. */
export function pickModel(
  wanted: string,
  connections: readonly ApiModelConnection[]
): Ready | 'none' | 'ambiguous' {
  const ready = readyModels(connections)
  const slash = wanted.indexOf('/')
  const matches =
    slash > 0
      ? ready.filter(
          (item) =>
            item.connection.provider === wanted.slice(0, slash) &&
            item.providerModel === wanted.slice(slash + 1)
        )
      : ready.filter((item) => item.providerModel === wanted)
  if (matches.length === 0) return 'none'
  const providers = new Set(matches.map((item) => item.connection.provider))
  if (providers.size > 1) return 'ambiguous'
  return matches[0]!
}

export type ModelCommandInput = Readonly<{
  args: readonly string[]
  out: (line: string) => void
  err: (line: string) => void
  /** The host's model calls; opened only once the arguments are valid. */
  client: () => Promise<AgentHqModelConnectionsClient>
}>

/** Runs one `adea model` command; returns the process exit code. */
export async function runModelCommand(input: ModelCommandInput): Promise<number> {
  const [action, wanted, ...extra] = input.args
  if (
    (action !== 'list' && action !== 'use') ||
    (action === 'list' && wanted !== undefined) ||
    (action === 'use' && (!wanted || extra.length > 0))
  ) {
    input.err(`usage: ${MODEL_USAGE}`)
    return 2
  }
  let client: AgentHqModelConnectionsClient
  try {
    client = await input.client()
  } catch (error) {
    input.err(error instanceof ModelHostUnavailable ? error.message : 'the Pi agent is unavailable')
    return 1
  }
  let inventory
  let saved
  try {
    inventory = await client.listModelConnections(HOST)
    saved = (await client.getWorkspaceModelDefaults(HOST)).defaults
  } catch {
    input.err('this machine’s Pi agent could not list its models; check adea status')
    return 1
  }

  if (action === 'list') {
    const ready = readyModels(inventory.connections)
    if (ready.length === 0) {
      input.out(
        'No models are ready on this machine. Add a key with adea provider add, or finish one with adea provider setup <id>.'
      )
      return 0
    }
    const lead = saved?.lead
    // A provider with a replaced connection still listed offers its models once.
    const shown = new Set<string>()
    for (const item of ready) {
      const name = `${item.connection.provider}/${item.providerModel}`
      const isLead =
        lead?.connectionRef === item.connection.connectionRef &&
        lead.providerModel === item.providerModel
      if (shown.has(name) && !isLead) continue
      shown.add(name)
      input.out(`${name}${isLead ? '  (Octy)' : ''}`)
    }
    if (!lead) input.out('Octy has no model yet: adea model use <model>.')
    return 0
  }

  const picked = pickModel(wanted!, inventory.connections)
  if (picked === 'none') {
    input.err(`no ready model is named ${wanted} here (adea model list)`)
    return 1
  }
  if (picked === 'ambiguous') {
    input.err(
      `more than one provider offers ${wanted}: name it as provider/model (adea model list)`
    )
    return 1
  }
  const choice: ApiModelChoice = {
    connectionRef: picked.connection.connectionRef,
    providerModel: picked.providerModel,
  }
  // The lead moves; the other roles keep what they had, and a role with none follows the lead.
  const choices: Partial<Record<ApiModelRole, ApiModelChoice>> = {}
  for (const role of ROLES) choices[role] = role === 'lead' ? choice : (saved?.[role] ?? choice)
  try {
    await client.setWorkspaceModelDefaults(HOST, {
      ...choices,
      expectedRevision: saved?.revision ?? 0,
      idempotencyKey: requestId(),
    })
  } catch {
    input.err('the Pi agent did not save the model (it may have changed meanwhile): retry')
    return 1
  }
  input.out(`Octy runs on ${picked.connection.provider}/${picked.providerModel}.`)
  return 0
}
