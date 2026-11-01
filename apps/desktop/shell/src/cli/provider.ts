// `adea provider`: put a provider key on this machine's Pi host, from this machine.
//
// A VPS has no window, and a key is never sent to it through Adea, so the operator enters it here.
// The command reuses the desktop shell's own provider-key handler (pi-device/local-credentials.ts):
// the key goes from this process to the Pi host on loopback and nowhere else, the host is reached
// with a short-lived credential signed by this machine's own local key, and the cloud is asked only
// whether this signed-in account may manage the workspace's keys. The key is read without echo
// from a terminal, or from piped standard input; it is never an argument or an environment value,
// and never printed.
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import {
  handlePiDeviceCredentialRequest,
  PI_DEVICE_CREDENTIAL_PROVIDERS,
  type PiDeviceLocalHost,
} from '../pi-device/local-credentials'
import { pairPiDevice, PiDevicePairingError } from '../pi-device/pairing'
import { CLI_SHELL_ORIGIN, liveCliSession } from './sign-in'
import { processAlive, readServeStatus } from './state'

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
}>

const CREDENTIAL_ID = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/
const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/

export const PROVIDER_USAGE = `adea provider list
  adea provider add [provider]       reads the key without echo, or from piped standard input
  adea provider rotate <id>          replaces a key's secret the same way
  adea provider revoke <id>`

type KeyRow = Readonly<Record<string, string | number>>

const idempotencyKey = () => `adea-cli-${randomBytes(12).toString('hex')}`

/** Runs one `adea provider` command; returns the process exit code. */
export async function runProviderCommand(input: ProviderCommandInput): Promise<number> {
  const [action, ...rest] = input.args
  if (action !== 'list' && action !== 'add' && action !== 'rotate' && action !== 'revoke') {
    input.err(`usage: ${PROVIDER_USAGE}`)
    return 2
  }
  const target = rest[0]
  if (action === 'revoke' || action === 'rotate') {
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

  const status = readServeStatus(input.dataDir)
  if (!status || status.status !== 'running' || !processAlive(status.pid) || !status.workspaceId) {
    input.err(
      'adea serve is not running with a ready Pi agent here: start it (adea serve, or the service) and wait for "running", then retry'
    )
    return 1
  }
  const session = liveCliSession(input.store, input.now?.() ?? Date.now())
  if (!session) {
    input.err('not signed in: run adea login')
    return 1
  }
  const doFetch = input.fetchImpl ?? fetch
  const hostOrigin = `http://127.0.0.1:${status.hostPort}`
  try {
    const ready = await doFetch(`${hostOrigin}/ready`, { signal: AbortSignal.timeout(5_000) })
    await ready.body?.cancel()
    if (ready.status !== 200) throw new Error('not ready')
  } catch {
    input.err('the Pi agent on this machine is not ready; check adea status')
    return 1
  }

  let pairing
  try {
    pairing = await pairPiDevice({
      cloudOrigin: input.cloudOrigin,
      shellOrigin: CLI_SHELL_ORIGIN,
      session,
      workspaceId: status.workspaceId,
      identity: derivePiDeviceIdentity(loadPiDeviceSeed(input.store)),
      displayName: hostname(),
      platform: `${process.platform}-${process.arch}`,
      softwareVersion: input.softwareVersion,
      fetchImpl: input.fetchImpl,
    })
  } catch (error) {
    input.err(
      error instanceof PiDevicePairingError && error.code === 'update_required'
        ? 'this adea is too old for the workspace: run adea update'
        : 'could not confirm this machine with Adea; try again, or check adea status'
    )
    return 1
  }
  const identity = derivePiDeviceIdentity(loadPiDeviceSeed(input.store))
  const host: PiDeviceLocalHost = {
    workspaceId: status.workspaceId,
    hostOrigin,
    pairing,
    identity,
    ready: () => true,
    recheck: () => undefined,
  }
  const base = `${input.cloudOrigin}/api/workspaces/${status.workspaceId}/provider-keys`
  const authorization = {
    authorization: `Desktop ${session.credential}`,
    'x-adea-desktop-session': session.sessionId,
    'x-adea-client': 'desktop',
  }
  const call = async (path: string, init?: { method: 'GET' | 'POST'; body?: unknown }) => {
    const response = await handlePiDeviceCredentialRequest(
      new Request(`${base}${path}`, {
        method: init?.method ?? 'GET',
        headers: { ...authorization, 'content-type': 'application/json' },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
      {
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
      }
    )
    return response ?? new Response(null, { status: 404 })
  }
  const refusal = async (response: Response): Promise<number> => {
    const body = (await response.json().catch(() => null)) as { code?: unknown } | null
    const code = typeof body?.code === 'string' ? body.code : `status ${response.status}`
    input.err(
      response.status === 403
        ? 'this account may not change the workspace’s keys (owners and admins only)'
        : response.status === 401
          ? 'the session was refused: run adea login'
          : `the Pi agent refused it (${code})`
    )
    return 1
  }
  const show = (row: KeyRow) =>
    input.out(
      `${row.credentialId ?? row.id}  ${row.provider}  ${row.status}  revision ${row.revision}  ${row.connectorRef}`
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
    return 0
  }
  const response = await call('', {
    method: 'POST',
    body: {
      provider,
      connectorRef: `${provider}:default`,
      idempotencyKey: idempotencyKey(),
      secret: secret.trim(),
    },
  })
  if (!response.ok) return refusal(response)
  const created = (await response.json()) as { connection?: KeyRow }
  if (created.connection) show(created.connection)
  input.out('Added. The key is in this machine’s vault only.')
  return 0
}
