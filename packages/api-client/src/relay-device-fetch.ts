import {
  encodeBase64Url,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { createRelaySession } from './relay-session.js'

/** Why a sealed request did not reach the machine or came back unusable. */
export class RelayDeviceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code)
    this.name = 'RelayDeviceError'
  }
}

const DEVICE_PATH = /^\/v[0-9]+\/[A-Za-z0-9/_.:%?=&-]*$/
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/** Where a session's sealed calls go: its approved session, the trusted keyring and the machine. */
export type RelayDeviceOptions = Readonly<{
  session: Pick<ReturnType<typeof createRelaySession>, 'sealCommand'>
  /** The trusted keyring, from the session's `approval()`. */
  keyring: () => AuthorizedSenderKeyring | Promise<AuthorizedSenderKeyring>
  /** Posts one envelope to Adea and returns its raw answer. */
  post: (path: string, envelope: unknown) => Promise<Response>
  /** The Adea workspace and runtime node that route the envelope. */
  workspaceId: string
  runtimeNodeId: string
  /** The machine's relay device id, as its keyring entry names it. */
  deviceId: string
}>

/** The machine's answer, and what lets Adea attest it: its signed result and the opened plaintext. */
export type RelayDeviceAnswer = Readonly<{
  status: number
  body: unknown
  attestation: Readonly<{ result: unknown; plaintext: string }>
}>

/**
 * Carries one call to one of the workspace's machines as a sealed, signed `device_request`. Adea
 * forwards the opaque envelope and never sees the path, the body or the answer. Only the machine's
 * sealed answer to this exact command is accepted.
 */
export function createRelayDeviceCall(options: RelayDeviceOptions) {
  const route = `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/runtime-nodes/${encodeURIComponent(options.runtimeNodeId)}/relay`
  return async (request: {
    method: string
    path: string
    body?: unknown
  }): Promise<RelayDeviceAnswer> => {
    const method = request.method.toUpperCase()
    if (!DEVICE_PATH.test(request.path) || !METHODS.has(method))
      throw new RelayDeviceError('RELAY_REQUEST_INVALID', 0)
    const sealed = await options.session.sealCommand({
      keyring: await options.keyring(),
      targetDeviceId: options.deviceId,
      commandId: `cmd_${crypto.randomUUID().replaceAll('-', '')}`,
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      plaintext: new TextEncoder().encode(
        JSON.stringify({
          method,
          path: request.path,
          ...(request.body === undefined ? {} : { body: request.body }),
        })
      ),
    })
    const answer = await options.post(route, sealed.envelope)
    const answered: unknown = await answer.json().catch(() => null)
    if (answer.status !== 200) {
      const code =
        answered !== null &&
        typeof answered === 'object' &&
        typeof (answered as { code?: unknown }).code === 'string'
          ? (answered as { code: string }).code
          : 'RELAY_UNAVAILABLE'
      throw new RelayDeviceError(code, answer.status)
    }
    try {
      const plaintext = await sealed.open(answered)
      const value = JSON.parse(new TextDecoder().decode(plaintext)) as {
        status?: unknown
        body?: unknown
      } | null
      if (
        !value ||
        typeof value.status !== 'number' ||
        !Number.isInteger(value.status) ||
        value.status < 100 ||
        value.status > 599
      )
        throw new Error('invalid')
      return {
        status: value.status,
        body: value.body ?? null,
        attestation: { result: answered, plaintext: encodeBase64Url(plaintext) },
      }
    } catch {
      throw new RelayDeviceError('RELAY_RESULT_INVALID', answer.status)
    }
  }
}

/** A `fetch` over `createRelayDeviceCall`, so the Control Plane SDK can run against the machine. */
export function createRelayDeviceFetch(options: RelayDeviceOptions): typeof fetch {
  const call = createRelayDeviceCall(options)
  const relayFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const text = method === 'GET' ? '' : await request.text()
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      throw new RelayDeviceError('RELAY_REQUEST_INVALID', 0)
    }
    const answer = await call({ method, path: `${url.pathname}${url.search}`, body })
    return new Response(
      answer.status === 204 || answer.status === 304 ? null : JSON.stringify(answer.body),
      { status: answer.status, headers: { 'content-type': 'application/json' } }
    )
  }
  return relayFetch as typeof fetch
}
