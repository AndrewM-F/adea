import 'server-only'

/**
 * External agents in a signed-in workspace (#387) on the Effect request boundary. Binding takes
 * the agent-management permission, like creating any agent; marking the provider's side set up
 * takes membership; a reply takes the same conversation write check as any message post. The
 * handlers in `server/external-agent-binding-request.ts` then check that the caller owns the link,
 * and any other store failure is answered by the conversation error table.
 */
import {
  type AgentHqDatabase,
  bindExternalAgent,
  markExternalAgentSetUp,
  postExternalAgentReply,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'

import { provideRequestDatabase } from '../database'
import {
  externalAgentBindResponse,
  type ExternalAgentBindingStore,
  externalAgentReplyResponse,
  externalAgentSetupResponse,
} from '../external-agent-binding-request'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import { admitConversationWriteRoute, channelRouteMapping } from './channel-route'
import { requestDatabaseClient } from './database'
import type { WorkspaceRouteFailure } from './error-catalogue'
import type { RequestAuthority } from './request-authority'
import { admitWorkspaceRoute, workspaceRouteCommandStep } from './workspace-route'

/** The binding store, bound to one request's database. */
function externalAgentBindingStore(database: AgentHqDatabase): ExternalAgentBindingStore {
  return {
    bind: (principal, workspaceId, input) =>
      bindExternalAgent(database, workspaceId, principal, input),
    setUp: (principal, workspaceId, agentId) =>
      markExternalAgentSetUp(database, workspaceId, agentId, principal),
    reply: (principal, workspaceId, channelId, input) =>
      postExternalAgentReply(database, workspaceId, channelId, principal, input),
  }
}

/** The one HTTP mapping of these routes: the channel and message routes' table. */
export const externalAgentBindingRouteMapping = channelRouteMapping

export type ExternalAgentBindingProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority
>

function answered(
  resolution: WorkspacePrincipalResolution,
  handler: (store: ExternalAgentBindingStore, now: number) => Promise<Response>
) {
  return Effect.gen(function* () {
    const database = yield* requestDatabaseClient
    const now = yield* Clock.currentTimeMillis
    return yield* workspaceRouteCommandStep(resolution, () =>
      handler(externalAgentBindingStore(database), now)
    )
  })
}

/** POST /api/v1/workspaces/:workspaceId/external-agent-bindings */
export function externalAgentBindProgram(
  request: Request,
  workspaceId: string
): ExternalAgentBindingProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      return yield* answered(resolution, (store, now) =>
        externalAgentBindResponse(request, store, resolution, workspaceId, now)
      )
    })
  )
}

/** POST /api/v1/workspaces/:workspaceId/external-agent-bindings/:agentId/setup */
export function externalAgentSetupProgram(
  request: Request,
  params: Readonly<{ workspaceId: string; agentId: string }>
): ExternalAgentBindingProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', params.workspaceId)
      return yield* answered(resolution, (store, now) =>
        externalAgentSetupResponse(
          request,
          store,
          resolution,
          params.workspaceId,
          params.agentId,
          now
        )
      )
    })
  )
}

/** POST /api/v1/workspaces/:workspaceId/channels/:channelId/external-replies */
export function externalAgentReplyProgram(
  request: Request,
  params: Readonly<{ workspaceId: string; channelId: string }>
): ExternalAgentBindingProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitConversationWriteRoute(request, params.workspaceId, {
        channelId: params.channelId,
      })
      return yield* answered(resolution, (store) =>
        externalAgentReplyResponse(request, store, resolution, params.workspaceId, params.channelId)
      )
    })
  )
}
