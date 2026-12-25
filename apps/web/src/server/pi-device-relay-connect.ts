import {
  PI_DEVICE_RELAY_AUDIENCE,
  PI_DEVICE_RELAY_HANDOVER_HEADER,
} from '@adea-ai/types/pi-device-relay'
import { CONTROL_PLANE_SERVICE_PRINCIPAL_ID } from './control-plane-credential'
import {
  createLeadProductServiceVerifierEffect,
  runtimeNodeServiceTrust,
  type LeadProductServiceTrustResolver,
} from './lead-product-service-auth'
import { relayStub, type RelayNamespace } from './pi-device-relay'
import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/

/** Every refusal looks the same: no route, nothing cached. */
const refused = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })

/**
 * Opens a machine's relay socket. The machine presents a connect assertion signed with its runtime
 * node signing key for the one workspace it is paired to (audience `adea-pi-relay`); the socket is
 * accepted only after that verifies, and only until the assertion expires.
 */
export function handlePiDeviceRelayConnectEffect(
  request: Request,
  dependencies: Readonly<{
    namespace: RelayNamespace | undefined
    readTrust: Parameters<typeof runtimeNodeServiceTrust>[0]
    now?: () => number
  }>
): Effect.Effect<Response> {
  return Effect.gen(function* () {
    const url = new URL(request.url)
    const workspaceId = url.searchParams.get('workspaceId') ?? ''
    if (
      !dependencies.namespace ||
      request.method !== 'GET' ||
      request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
      url.searchParams.size !== 1 ||
      !WORKSPACE.test(workspaceId)
    )
      return refused()
    const now = dependencies.now ?? Date.now
    let resolved: { keyId: string; runtimeNodeRefId: string } | undefined
    const resolve: LeadProductServiceTrustResolver = async (keyId) => {
      const node = await dependencies.readTrust(keyId)
      resolved = node ? { keyId, runtimeNodeRefId: node.runtimeNodeRefId } : undefined
      return runtimeNodeServiceTrust(async () => node)(keyId)
    }
    const verify = createLeadProductServiceVerifierEffect(resolve, PI_DEVICE_RELAY_AUDIENCE, now)
    if (!(yield* verify(request, workspaceId, CONTROL_PLANE_SERVICE_PRINCIPAL_ID)) || !resolved)
      return refused()
    const expiresAt = verifiedExpiry(request)
    if (!expiresAt) return refused()
    const namespace = dependencies.namespace
    const runtimeNodeRefId = resolved.runtimeNodeRefId
    return yield* settledStep(() =>
      relayStub(namespace, workspaceId).fetch(
        new Request('https://pi-device-relay.invalid/connect', {
          headers: {
            upgrade: 'websocket',
            'x-pi-relay-node': runtimeNodeRefId,
            'x-pi-relay-expires': expiresAt,
            ...(request.headers.get(PI_DEVICE_RELAY_HANDOVER_HEADER) === '1'
              ? { 'x-pi-relay-handover': '1' }
              : {}),
          },
        })
      )
    )
  }).pipe(Effect.catchDefect(() => Effect.succeed(refused())))
}

export function handlePiDeviceRelayConnect(
  ...args: Parameters<typeof handlePiDeviceRelayConnectEffect>
): Promise<Response> {
  return runEffectPromise(handlePiDeviceRelayConnectEffect(...args))
}

/** The expiry of the assertion the verifier has just accepted. */
function verifiedExpiry(request: Request): string | undefined {
  const token = /^Bearer [^.]+\.([^.]+)\./i.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!token) return undefined
  const claims: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  const expiresAt =
    claims !== null && typeof claims === 'object'
      ? (claims as { expiresAt?: unknown }).expiresAt
      : undefined
  return typeof expiresAt === 'string' ? expiresAt : undefined
}
