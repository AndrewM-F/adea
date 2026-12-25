import { routeFailureResponse } from '../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import {
  controlPlaneScopeIds,
  findRuntimeNodeChallenge,
  GROUP_MEMBER_MACHINE_LIMIT,
  listRuntimeNodesForUser,
  registerRuntimeNode,
  runtimeNodeOwnerBySigningKey,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { runtimeNodeServiceIssuer } from '../../../../../../../server/runtime-node-service-issuer'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { absentUnlessTemporary } from '../../../../../../../server/database-failure'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import { admitMachineRoute } from '../../../../../../../server/group-member-machine-route'
import {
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
  readJsonBodyEffect,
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

/**
 * Whether a member without `runtime.invoke` may pair this machine (#388): never one somebody else
 * already paired, and only once the workspace has a verified keyring, so the machine can never be
 * the keyring's anchor; a manager device still has to approve it before it takes any command.
 */
async function memberMayPair(
  database: Parameters<typeof listRuntimeNodesForUser>[0],
  workspaceId: string,
  userId: string,
  signingPublicKey: string
): Promise<boolean> {
  const owner = await runtimeNodeOwnerBySigningKey(database, workspaceId, signingPublicKey)
  if (owner !== undefined && owner !== userId) return false
  const scope = await controlPlaneScopeIds(database, { workspaceId })
  if (!scope?.workspaceId) return false
  const stored = await storedRelayKeyringText(scope.workspaceId)
  const anchor = relayKeyringAnchor(await listRuntimeNodesForUser(database, workspaceId), stored)
  return Boolean(anchor && (await verifiedStoredRelayKeyring(stored, anchor, scope.workspaceId)))
}

function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        // A member admitted to a group, without `runtime.invoke`, may pair a machine of their own:
        // it serves only their own group turns (#388).
        const { resolution, groupScoped } = yield* admitMachineRoute(request, workspaceId)
        const body = yield* readJsonBodyEffect(request)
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
          }).catch(absentUnlessTemporary)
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
        if (groupScoped) {
          const allowed = yield* Effect.promise(() =>
            memberMayPair(database, workspaceId, resolution.principal.userId, signing!.publicKey)
          )
          if (!allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        }

        return yield* workspaceRouteCommandStep(resolution, async () => {
          const node = await registerRuntimeNode(database, {
            challengeId: parsed.challengeId,
            displayName: parsed.displayName,
            hostId: parsed.hostId,
            keys: parsed.keys,
            kind: parsed.kind,
            ownerUserId: resolution.principal.userId,
            ...(groupScoped ? { ownerMachineLimit: GROUP_MEMBER_MACHINE_LIMIT } : {}),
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
