// `adea provider`: put a provider key on this machine's Pi host, from this machine.
//
// A VPS has no window, and a key is never sent to it through Adea, so the operator enters it here.
// The command reuses the desktop shell's own provider-key handler (pi-device/local-credentials.ts):
// the key goes from this process to the Pi host on loopback and nowhere else, and the host is
// reached with a short-lived credential signed by this machine's own local key. The key is read
// without echo from a terminal, or from piped standard input; it is never an argument or an
// environment value, and never printed.
//
// Which host gets it follows what `adea serve` runs, never a fallback from one to the other:
// - serving a workspace (signed in, `adea workspace use`): the cloud is asked only whether this
//   signed-in account may manage the workspace's keys, as in the desktop app's Settings.
// - serving only this machine (no workspace; the direct-only host `adea serve --listen` pairs on):
//   the host runs on the device-local pairing, which no account owns. Whoever runs this command as
//   the user that owns the data directory and the secret store is its owner, as the desktop app's
//   own window is (`localOwner`), so no cloud is asked. The key lands in that host's vault, the one
//   turns run on this machine use, including the turns a directly paired desktop runs here.
//
// A saved key is only a credential: `add` and `rotate` then set up its models on the host
// (model.ts), as the desktop app's Settings does, and `setup` runs that again for a saved key.
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'

import type { VaultKeyStore } from '../dev-runtime/vault'
import {
  derivePiDeviceIdentity,
  loadPiDeviceSeed,
  PI_DEVICE_SEED_ACCOUNT,
  PI_DEVICE_SEED_SERVICE,
} from '../pi-device/identity'
import {
  handlePiDeviceCredentialRequest,
  PI_DEVICE_CREDENTIAL_PROVIDERS,
  type LocalCredentialContext,
  type PiDeviceLocalHost,
} from '../pi-device/local-credentials'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import { pairPiDevice, PiDevicePairingError } from '../pi-device/pairing'
import { CLI_SHELL_ORIGIN, liveCliSession } from './sign-in'
import { processAlive, readServeStatus, type CliServeStatus } from './state'

export type ProviderCommandInput = Readonly<{
  /** `list`, `add` or `revoke`, then that command's arguments. */
  args: readonly string[]
  dataDir: string
  cloudOrigin: string
  store: VaultKeyStore
  softwareVersion: string
  out: (line: string) => void
  err: (line: string) => void
  /** Reads a secret without echoing it; null when there is none to read. */
  readSecret: (question: string) => Promise<string | null>
  fetchImpl?: typeof fetch
  now?: () => number
  /** This machine's host model calls (model.ts); tests pass their own. */
  modelConnections?: () => Promise<AgentHqModelConnectionsClient>
}>

const CREDENTIAL_ID = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/
const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/

const PROVIDER_USAGE = `adea provider list
  adea provider add [provider]       reads the key without echo, or from piped standard input
  adea provider rotate <id>          replaces a key's secret the same way
  adea provider setup <id>           sets up a saved key's models again
  adea provider revoke <id>`

type KeyRow = Readonly<Record<string, string | number>>

/** A serve status as `adea serve` names it (`PiDeviceStatus`), safe to repeat to the operator. */
const SERVE_STATUS = /^[a-z][a-z_]{0,63}$/
/**
 * The route the shared handler answers for the device-local host. It has no Adea workspace; the
 * host itself is addressed by its pairing's own workspace, so this name never leaves the process.
 */
const DEVICE_LOCAL_ROUTE_WORKSPACE = '00000000-0000-0000-0000-000000000000'

/**
 * What `adea serve` is doing here, for this command: not running at all, running but its Pi agent
 * not serving yet, serving a workspace, or serving only this machine (no workspace).
 */
export type ProviderServeState =
  | Readonly<{ kind: 'not_running' }>
  | Readonly<{ kind: 'not_serving'; status: string | undefined }>
  | Readonly<{ kind: 'workspace'; serve: CliServeStatus; workspaceId: string }>
  | Readonly<{ kind: 'this_machine'; serve: CliServeStatus }>

export function providerServeState(
  serve: CliServeStatus | undefined,
  alive: (pid: number) => boolean = processAlive
): ProviderServeState {
  if (!serve || serve.status === 'stopped' || !alive(serve.pid)) return { kind: 'not_running' }
  if (serve.status !== 'running')
    return {
      kind: 'not_serving',
      status: SERVE_STATUS.test(serve.status) ? serve.status : undefined,
    }
  return serve.workspaceId &&
    (serve.relayAdmission === undefined || serve.relayAdmission === 'paired')
    ? { kind: 'workspace', serve, workspaceId: serve.workspaceId }
    : { kind: 'this_machine', serve }
}

const idempotencyKey = () => `adea-cli-${randomBytes(12).toString('hex')}`

/** Runs one `adea provider` command; returns the process exit code. */
export async function runProviderCommand(input: ProviderCommandInput): Promise<number> {
  const [action, ...rest] = input.args
  if (
    action !== 'list' &&
    action !== 'add' &&
    action !== 'rotate' &&
    action !== 'setup' &&
    action !== 'revoke'
  ) {
    input.err(`usage: ${PROVIDER_USAGE}`)
    return 2
  }
  const target = rest[0]
  if (action === 'revoke' || action === 'rotate' || action === 'setup') {
    if (!target || !CREDENTIAL_ID.test(target)) {
      input.err(`adea provider ${action} <id> needs a key id from adea provider list`)
      return 2
    }
  }
  const provider = action === 'add' ? (target ?? 'openai') : undefined
  if (provider !== undefined && !PROVIDER.test(provider)) {
    input.err('that is not a provider name')
    return 2
  }
  if (provider !== undefined && !PI_DEVICE_CREDENTIAL_PROVIDERS.has(provider)) {
    input.err(
      `this machine's Pi host cannot use keys for ${provider}; supported: ${[...PI_DEVICE_CREDENTIAL_PROVIDERS].join(', ')}`
    )
    return 1
  }

  const state = providerServeState(readServeStatus(input.dataDir))
  if (state.kind === 'not_running') {
    input.err(
      'adea serve is not running here: start it (adea serve, or the service) and wait for "running", then retry'
    )
    return 1
  }
  if (state.kind === 'not_serving') {
    input.err(
      `adea serve is running, but this machine’s Pi agent is not serving yet${state.status ? ` (${state.status})` : ''}: wait until adea status says "running", then retry`
    )
    return 1
  }
  const doFetch = input.fetchImpl ?? fetch
  const hostOrigin = `http://127.0.0.1:${state.serve.hostPort}`
  const hostReady = async () => {
    try {
      const ready = await doFetch(`${hostOrigin}/ready`, { signal: AbortSignal.timeout(5_000) })
      await ready.body?.cancel()
      return ready.status === 200
    } catch {
      return false
    }
  }
  const keys =
    state.kind === 'workspace'
      ? await workspaceTarget(
          input,
          state.workspaceId,
          state.serve.displayName,
          hostOrigin,
          hostReady,
          doFetch
        )
      : await deviceLocalTarget(input, state.serve, hostOrigin, hostReady)
  if (typeof keys === 'number') return keys

  const call = async (path: string, init?: { method: 'GET' | 'POST'; body?: unknown }) => {
    const response = await handlePiDeviceCredentialRequest(
      new Request(`${keys.base}${path}`, {
        method: init?.method ?? 'GET',
        headers: { ...keys.headers, 'content-type': 'application/json' },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
      keys.context
    )
    return response ?? new Response(null, { status: 404 })
  }
  const refusal = async (response: Response): Promise<number> => {
    const body = (await response.json().catch(() => null)) as { code?: unknown } | null
    const code = typeof body?.code === 'string' ? body.code : `status ${response.status}`
    input.err(
      response.status === 403
        ? 'this account may not add keys here (owners, admins and people in a group only)'
        : response.status === 401
          ? 'the session was refused: run adea login'
          : `the Pi agent refused it (${code})`
    )
    return 1
  }
  /** Sets up a saved key's models on the host; false when that did not finish. */
  const setUpModels = async (row: KeyRow): Promise<boolean> => {
    const { openHostModelConnections, setUpKeyModels } = await import('./model')
    const key = {
      credentialId: String(row.credentialId ?? row.id),
      provider: String(row.provider),
      revision: Number(row.revision),
    }
    let client: AgentHqModelConnectionsClient
    try {
      client = await (
        input.modelConnections ??
        (() =>
          openHostModelConnections({
            dataDir: input.dataDir,
            store: input.store,
            fetchImpl: input.fetchImpl,
          }))
      )()
    } catch {
      input.err(
        `The key is saved, but its models could not be set up now: run adea provider setup ${key.credentialId} to try again.`
      )
      return false
    }
    const result = await setUpKeyModels(client, key)
    for (const line of result.lines)
      (result.ok ? input.out : input.err)(line.replace('<id>', key.credentialId))
    return result.ok
  }
  const show = (row: KeyRow) =>
    input.out(
      `${row.credentialId ?? row.id}  ${row.provider}  ${row.status}  revision ${row.revision}`
    )

  if (action === 'list') {
    const response = await call('')
    if (!response.ok) return refusal(response)
    const body = (await response.json()) as { connections?: KeyRow[] }
    const rows = body.connections ?? []
    for (const row of rows) show(row)
    if (rows.length === 0)
      input.out('No provider keys on this machine. Add one with adea provider add.')
    return 0
  }

  if (action === 'setup') {
    const listed = await call('')
    if (!listed.ok) return refusal(listed)
    const rows = ((await listed.json()) as { connections?: KeyRow[] }).connections ?? []
    const current = rows.find((row) => (row.credentialId ?? row.id) === target)
    if (!current || current.status !== 'active' || typeof current.revision !== 'number') {
      input.err('no active key on this machine has that id (adea provider list)')
      return 1
    }
    return (await setUpModels(current)) ? 0 : 1
  }

  if (action === 'revoke') {
    const response = await call(`/${target}/revoke`, {
      method: 'POST',
      body: { idempotencyKey: idempotencyKey() },
    })
    if (!response.ok) return refusal(response)
    input.out('Revoked. The Pi agent can no longer use that key.')
    return 0
  }

  const secret = await input.readSecret(
    action === 'add' ? `${provider} API key (not shown): ` : 'new API key (not shown): '
  )
  if (secret === null || secret.trim() === '') {
    input.err('no key was given')
    return 1
  }
  if (action === 'rotate') {
    const listed = await call('')
    if (!listed.ok) return refusal(listed)
    const rows = ((await listed.json()) as { connections?: KeyRow[] }).connections ?? []
    const current = rows.find((row) => (row.credentialId ?? row.id) === target)
    if (!current || typeof current.revision !== 'number') {
      input.err('no key on this machine has that id (adea provider list)')
      return 1
    }
    const response = await call(`/${target}/rotate`, {
      method: 'POST',
      body: {
        expectedRevision: current.revision,
        idempotencyKey: idempotencyKey(),
        secret: secret.trim(),
      },
    })
    if (!response.ok) return refusal(response)
    input.out('Rotated.')
    const rotated = ((await response.json().catch(() => null)) as { connection?: KeyRow } | null)
      ?.connection
    // A new revision needs its own model connection; the old one's defaults move to it.
    const next = rotated ?? { ...current, revision: current.revision + 1 }
    return (await setUpModels(next)) ? 0 : 1
  }
  const response = await call('', {
    method: 'POST',
    body: {
      provider,
      idempotencyKey: idempotencyKey(),
      secret: secret.trim(),
    },
  })
  if (!response.ok) return refusal(response)
  const created = (await response.json()) as { connection?: KeyRow }
  if (created.connection) show(created.connection)
  input.out('Added. The key is in this machine’s vault only.')
  if (!created.connection) return 0
  return (await setUpModels(created.connection)) ? 0 : 1
}

type ProviderTarget = Readonly<{
  /** The provider-keys route the shared handler answers. */
  base: string
  headers: Readonly<Record<string, string>>
  context: LocalCredentialContext
}>

/** A workspace's host: this signed-in account must be one that may manage the workspace's keys. */
async function workspaceTarget(
  input: ProviderCommandInput,
  workspaceId: string,
  /** The name serve pairs under, when its status recorded one. */
  displayName: string | undefined,
  hostOrigin: string,
  hostReady: () => Promise<boolean>,
  doFetch: typeof fetch
): Promise<ProviderTarget | number> {
  const session = liveCliSession(input.store, input.now?.() ?? Date.now())
  if (!session) {
    input.err('not signed in: run adea login')
    return 1
  }
  if (!(await hostReady())) {
    input.err('the Pi agent on this machine is not ready; check adea status')
    return 1
  }
  let pairing
  let identity
  try {
    // One seed read (a keychain spawn) serves both the pairing and the host below.
    identity = derivePiDeviceIdentity(loadPiDeviceSeed(input.store))
    pairing = await pairPiDevice({
      cloudOrigin: input.cloudOrigin,
      shellOrigin: CLI_SHELL_ORIGIN,
      session,
      workspaceId,
      identity,
      // The name serve pairs under: pairing again with the host name would rename the machine.
      displayName: displayName ?? hostname(),
      platform: `${process.platform}-${process.arch}`,
      softwareVersion: input.softwareVersion,
      install: 'server',
      fetchImpl: input.fetchImpl,
    })
  } catch (error) {
    input.err(
      error instanceof PiDevicePairingError && error.code === 'update_required'
        ? 'this adea is too old for the workspace: run adea update'
        : 'could not confirm this machine with ADEA; try again, or check adea status'
    )
    return 1
  }
  const host: PiDeviceLocalHost = {
    workspaceId,
    hostOrigin,
    pairing,
    identity,
    ready: () => true,
    recheck: () => undefined,
  }
  return {
    base: `${input.cloudOrigin}/api/workspaces/${workspaceId}/provider-keys`,
    headers: {
      authorization: `Desktop ${session.credential}`,
      'x-adea-desktop-session': session.sessionId,
      'x-adea-client': 'desktop',
    },
    context: {
      host: () => host,
      session: () => session,
      // Only the question "may this account manage keys here" goes to the cloud.
      cloud: (request) => {
        const headers = new Headers(request.headers)
        headers.set('origin', CLI_SHELL_ORIGIN)
        return doFetch(new Request(request, { headers }))
      },
      fetchImpl: input.fetchImpl,
      ...(input.now ? { now: input.now } : {}),
    },
  }
}

/**
 * The device-local host serve runs when this machine serves no workspace. It is used only when
 * serve reports that very host (its pairing's workspace, derived from this machine's seed), so a
 * key never lands in a vault serve is not running; nothing here talks to the cloud, and no seed is
 * created: a machine whose serve never made one has no host to hold a key.
 */
async function deviceLocalTarget(
  input: ProviderCommandInput,
  serve: CliServeStatus,
  hostOrigin: string,
  hostReady: () => Promise<boolean>
): Promise<ProviderTarget | number> {
  if (!(await hostReady())) {
    input.err('the Pi agent on this machine is not ready; check adea status')
    return 1
  }
  let seed: Buffer | undefined
  try {
    seed = input.store.get(PI_DEVICE_SEED_SERVICE, PI_DEVICE_SEED_ACCOUNT)
  } catch {
    input.err('the secret store could not be read; check adea status')
    return 1
  }
  let host: PiDeviceLocalHost | undefined
  try {
    if (seed) {
      const identity = derivePiDeviceIdentity(seed)
      const pairing = deriveLocalPiDevicePairing(seed, identity)
      if (serve.hostWorkspaceId === pairing.controlPlaneWorkspaceId)
        host = {
          workspaceId: DEVICE_LOCAL_ROUTE_WORKSPACE,
          hostOrigin,
          pairing,
          identity,
          ready: () => true,
          recheck: () => undefined,
        }
    }
  } catch {
    host = undefined
  }
  if (!host) {
    input.err(
      'adea serve is not running this machine’s own Pi agent (no workspace is chosen, and its host is not the one this secret store keys): restart adea serve, then retry'
    )
    return 1
  }
  const running = host
  return {
    base: `http://127.0.0.1/api/workspaces/${DEVICE_LOCAL_ROUTE_WORKSPACE}/provider-keys`,
    headers: {},
    context: {
      host: () => running,
      // The operator runs as the user that owns this machine's data directory and secret store,
      // which is what the device-local host trusts; no account owns it, so none is asked.
      localOwner: true,
      session: () => null,
      cloud: () => Promise.reject(new Error('NO_CLOUD')),
      fetchImpl: input.fetchImpl,
      ...(input.now ? { now: input.now } : {}),
    },
  }
}
