import { routeFailureResponse } from '../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import {
  controlPlaneScopeIds,
  findRuntimeNodeChallenge,
  listRuntimeNodesForUser,
  registerRuntimeNode,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { runtimeNodeServiceIssuer } from '../../../../../../../server/runtime-node-service-issuer'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../server/effect/workspace-route'
import { keyringHead } from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  relayKeyringAnchor,
  verifiedStoredRelayKeyring,
} from '../../../../../../../server/pi-device-relay-primary'
import { relayObject } from '../../../../../../../server/pi-device-relay'
import { workerBindings } from '../../../../../../../server/worker-bindings'
import {
  handleDesktopWorkspacePreflight,
  withDesktopWorkspaceCors,
} from '../../../../../../../server/desktop-workspace'
import {
  deviceSoftwareVersionSupported,
  MINIMUM_DEVICE_SOFTWARE_VERSION,
  parseRuntimeNodeRegistration,
} from '../../../../../../../server/runtime-node-request'
import { verifyRuntimeNodeProof } from '../../../../../../../server/runtime-node-proof'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import {
  readJsonBody,
  runtimeNodeRefusalResponse,
} from '../../../../../../../server/runtime-node-route'

/** The stored sender keyring, parsed, or null when there is none or no relay binding. */
async function storedRelayKeyringText(controlPlaneWorkspaceId: string): Promise<unknown> {
  const namespace = workerBindings()?.PI_DEVICE_RELAY
  if (!namespace) return null
  try {
    const stored = await relayObject(namespace, controlPlaneWorkspaceId, '/keyring')
    return stored.status === 200 ? ((await stored.json()) as unknown) : null
  } catch {
    return null
  }
}

function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
        const body = yield* Effect.promise(() => readJsonBody(request))
        const parsed = parseRuntimeNodeRegistration(body)
        if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        // An older build is told to update before it pairs, not left to fail on its first request.
        if (!deviceSoftwareVersionSupported(parsed.softwareVersion)) {
          return withDesktopWorkspaceCors(
            Response.json(
              {
                code: 'update_required',
                minimumVersion: MINIMUM_DEVICE_SOFTWARE_VERSION,
                message: `This machine runs ADEA ${parsed.softwareVersion}. Update to ${MINIMUM_DEVICE_SOFTWARE_VERSION} or newer to connect it.`,
              },
              { status: 426 }
            ),
            request
          )
        }

        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        const challenge = yield* Effect.promise(() =>
          findRuntimeNodeChallenge(database, {
            challengeId: parsed.challengeId,
            workspaceId,
          }).catch(() => null)
        )
        if (!challenge) return yield* Effect.fail(new WorkspaceRouteUnavailable())

        // A proof that does not verify against the presented signing key is refused
        // before any state changes.
        const signing = parsed.keys.find((key) => key.role === 'signing')
        const verified = yield* Effect.promise(() =>
          verifyRuntimeNodeProof({
            challengeId: parsed.challengeId,
            kind: parsed.kind,
            nonce: challenge.nonce,
            publicKey: signing!.publicKey,
            purpose: 'pair',
            signature: parsed.signature,
            workspaceId,
          })
        )
        if (!verified) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        return yield* workspaceRouteCommandStep(resolution, async () => {
          const node = await registerRuntimeNode(database, {
            challengeId: parsed.challengeId,
            displayName: parsed.displayName,
            keys: parsed.keys,
            kind: parsed.kind,
            ownerUserId: resolution.principal.userId,
            platform: parsed.platform,
            softwareVersion: parsed.softwareVersion,
            trustMetadata: parsed.trustMetadata,
            workspaceId,
          })
          // What the node's own Pi host needs to serve this workspace: the Control Plane workspace it
          // answers for, and for the end-to-end relay the principal it acts for and the keyring's
          // anchor (genesis) device, whose key every machine pins and every manager chains to. It
          // stays the same once a keyring exists, whichever device manages it now. All are public
          // identifiers. Once a keyring exists, also its head (version, revision, digest, last
          // manager certificate, revocations): a machine that has accepted no keyring yet trusts the
          // chain from there rather than from the genesis key alone, so a manager removed before it
          // paired, the genesis device included, cannot hand it a branch.
          const scope = await controlPlaneScopeIds(database, { workspaceId })
          const stored = scope?.workspaceId ? await storedRelayKeyringText(scope.workspaceId) : null
          const primary = relayKeyringAnchor(
            await listRuntimeNodesForUser(database, workspaceId),
            stored
          )
          const keyring =
            primary && scope?.workspaceId
              ? await verifiedStoredRelayKeyring(stored, primary, scope.workspaceId)
              : null
          const piHost = {
            controlPlaneWorkspaceId: scope?.workspaceId ?? null,
            assertionIssuer: runtimeNodeServiceIssuer(node.controlPlaneRuntimeNodeRefId),
            relay: primary && {
              principalId: `user:${resolution.principal.userId}`,
              ...primary,
              ...(keyring ? { keyringHead: await keyringHead(keyring) } : {}),
            },
          }
          return workspaceJsonResponse({ node, piHost }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    {
      request,
      mapping: (error) =>
        routeFailureResponse(error, request, (cause) => runtimeNodeRefusalResponse(request, cause)),
    }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/runtime-nodes/pair')({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
