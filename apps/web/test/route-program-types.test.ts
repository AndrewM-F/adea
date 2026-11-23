import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import {
  addressTurnRequestProgram,
  cancelTurnRequestProgram,
  listTurnsRequestProgram,
} from '../src/server/addressed-turn-routes'
import { deviceSyncProgram } from '../src/server/device-sync-routes'
import type {
  AccountProgram,
  accountAgentLookupProgram,
  accountAgentsProgram,
} from '../src/server/effect/account'
import type { RequestDatabase } from '../src/server/effect/database'
import type { RequestAuthority } from '../src/server/effect/request-authority'
import type { RuntimeConfig } from '../src/server/effect/runtime-config'
import type { RequestServices } from '../src/server/effect/services'
import type {
  InstallationRouteFailure,
  marketplaceInstallationProgram,
} from '../src/server/marketplace-installation-request'
import type {
  marketplaceCatalogProgram,
  marketplaceInstallationsListProgram,
  marketplaceInstallProgram,
} from '../src/server/marketplace-route-programs'
import type { MarketplaceRouteFailure } from '../src/server/marketplace-route'
import type { taskDetailProgram, taskUpdateProgram } from '../src/server/task-detail-request'
import type { taskActionProgram } from '../src/server/task-request'
import type { restoreProjectProgram } from '../src/server/project-restore-request'
import type { WorkspaceRouteFailure } from '../src/server/effect/workspace-route'

import type {
  workspaceListProgram,
  workspaceCreateProgram,
  workspaceDetailProgram,
  workspaceUpdateProgram,
  workspaceDeletionStateProgram,
  workspaceReopenProgram,
  workspaceBootstrapProgram,
  workspaceClaimProgram,
  workspaceReorderProgram,
} from '../src/server/workspace-lifecycle-programs'
import type {
  agentListProgram,
  agentCreateProgram,
  agentDetailProgram,
  agentRemoveProgram,
  agentPresentationProgram,
  agentProjectProgram,
  agentLeadProgram,
} from '../src/server/agent-route-programs'
import type {
  invitationListProgram,
  invitationCreateProgram,
  invitationRevokeProgram,
  memberListProgram,
} from '../src/server/membership-route-programs'
import type {
  projectCreateProgram,
  projectDetailProgram,
  projectUpdateProgram,
  projectDeleteProgram,
  projectMemberListProgram,
  projectMemberSetProgram,
  projectMemberRemoveProgram,
  projectVisibilityProgram,
  projectReorderProgram,
} from '../src/server/project-route-programs'

import type { taskListProgram, taskCreateProgram } from '../src/server/task-route-programs'
import type { workspaceArchivedProgram } from '../src/server/workspace-archived-handler'
import type { workspaceArchiveProgram } from '../src/server/workspace-archive-handler'
import type { workspaceDeletionProgram } from '../src/server/workspace-deletion-handler'
import type { projectListProgram } from '../src/server/project-list-handler'
import type { agentProfileChange } from '../src/server/agent-profile-route'

// Adea #286 round 3: every exported route program declares its success, expected-error and
// dependency types. These compile-time checks fail the typecheck if a program's signature drifts
// from Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase>.
type ProgramOf<F> = F extends (...args: never[]) => infer R ? R : never
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type WorkspaceProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase
>

const addressTurnTyped: Exact<ProgramOf<typeof addressTurnRequestProgram>, WorkspaceProgram> = true
const listTurnsTyped: Exact<ProgramOf<typeof listTurnsRequestProgram>, WorkspaceProgram> = true
const cancelTurnTyped: Exact<ProgramOf<typeof cancelTurnRequestProgram>, WorkspaceProgram> = true
const deviceSyncTyped: Exact<
  ProgramOf<typeof deviceSyncProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestDatabase | RuntimeConfig>
> = true

// Adea #286 round 6: the account, marketplace and project-restore programs that were plain
// functions on the Effect boundary now declare their success, failure and dependency types.
const accountAgentsTyped: Exact<ProgramOf<typeof accountAgentsProgram>, AccountProgram> = true
const accountAgentLookupTyped: Exact<
  ProgramOf<typeof accountAgentLookupProgram>,
  AccountProgram
> = true
const marketplaceCatalogTyped: Exact<
  ProgramOf<typeof marketplaceCatalogProgram>,
  Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority>
> = true
const marketplaceInstallationsListTyped: Exact<
  ProgramOf<typeof marketplaceInstallationsListProgram>,
  Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority>
> = true
const marketplaceInstallTyped: Exact<
  ProgramOf<typeof marketplaceInstallProgram>,
  Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority>
> = true
const marketplaceInstallationTyped: Exact<
  ProgramOf<typeof marketplaceInstallationProgram>,
  Effect.Effect<Response, InstallationRouteFailure, RuntimeConfig>
> = true
const taskActionTyped: Exact<
  ProgramOf<typeof taskActionProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestServices>
> = true
const taskDetailTyped: Exact<
  ProgramOf<typeof taskDetailProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestServices>
> = true
const taskUpdateTyped: Exact<
  ProgramOf<typeof taskUpdateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestServices>
> = true
const restoreProjectTyped: Exact<
  ProgramOf<typeof restoreProjectProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestServices>
> = true
const workspaceListProgramTyped: Exact<
  ProgramOf<typeof workspaceListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceCreateProgramTyped: Exact<
  ProgramOf<typeof workspaceCreateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceDetailProgramTyped: Exact<
  ProgramOf<typeof workspaceDetailProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceUpdateProgramTyped: Exact<
  ProgramOf<typeof workspaceUpdateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceDeletionStateProgramTyped: Exact<
  ProgramOf<typeof workspaceDeletionStateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceReopenProgramTyped: Exact<
  ProgramOf<typeof workspaceReopenProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceBootstrapProgramTyped: Exact<
  ProgramOf<typeof workspaceBootstrapProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceClaimProgramTyped: Exact<
  ProgramOf<typeof workspaceClaimProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceReorderProgramTyped: Exact<
  ProgramOf<typeof workspaceReorderProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const agentListProgramTyped: Exact<
  ProgramOf<typeof agentListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentCreateProgramTyped: Exact<
  ProgramOf<typeof agentCreateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentDetailProgramTyped: Exact<
  ProgramOf<typeof agentDetailProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentRemoveProgramTyped: Exact<
  ProgramOf<typeof agentRemoveProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentPresentationProgramTyped: Exact<
  ProgramOf<typeof agentPresentationProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentProjectProgramTyped: Exact<
  ProgramOf<typeof agentProjectProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const agentLeadProgramTyped: Exact<
  ProgramOf<typeof agentLeadProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const invitationListProgramTyped: Exact<
  ProgramOf<typeof invitationListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const invitationCreateProgramTyped: Exact<
  ProgramOf<typeof invitationCreateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const invitationRevokeProgramTyped: Exact<
  ProgramOf<typeof invitationRevokeProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const memberListProgramTyped: Exact<
  ProgramOf<typeof memberListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectCreateProgramTyped: Exact<
  ProgramOf<typeof projectCreateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestServices>
> = true
const projectDetailProgramTyped: Exact<
  ProgramOf<typeof projectDetailProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectUpdateProgramTyped: Exact<
  ProgramOf<typeof projectUpdateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectDeleteProgramTyped: Exact<
  ProgramOf<typeof projectDeleteProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectMemberListProgramTyped: Exact<
  ProgramOf<typeof projectMemberListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectMemberSetProgramTyped: Exact<
  ProgramOf<typeof projectMemberSetProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectMemberRemoveProgramTyped: Exact<
  ProgramOf<typeof projectMemberRemoveProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectVisibilityProgramTyped: Exact<
  ProgramOf<typeof projectVisibilityProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const projectReorderProgramTyped: Exact<
  ProgramOf<typeof projectReorderProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const taskListTyped: Exact<
  ProgramOf<typeof taskListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const taskCreateTyped: Exact<
  ProgramOf<typeof taskCreateProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority>
> = true
const workspaceArchivedTyped: Exact<
  ProgramOf<typeof workspaceArchivedProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RuntimeConfig>
> = true
const workspaceArchiveTyped: Exact<
  ProgramOf<typeof workspaceArchiveProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase | RuntimeConfig>
> = true
const workspaceDeletionTyped: Exact<
  ProgramOf<typeof workspaceDeletionProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RuntimeConfig>
> = true
const projectListTyped: Exact<
  ProgramOf<typeof projectListProgram>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RuntimeConfig>
> = true
const agentProfileTyped: Exact<
  ProgramOf<typeof agentProfileChange>,
  Effect.Effect<Response, WorkspaceRouteFailure, RequestDatabase | RuntimeConfig>
> = true

describe('route programs', () => {
  test('the task, archive, deletion, project list and profile programs carry explicit types', () => {
    expect(
      [
        taskListTyped,
        taskCreateTyped,
        workspaceArchivedTyped,
        workspaceArchiveTyped,
        workspaceDeletionTyped,
        projectListTyped,
        agentProfileTyped,
      ].every((typed) => typed === true)
    ).toBe(true)
  })

  test('the workspace, agent, invitation, member and project route programs carry explicit Effect<A, E, R> types', () => {
    expect(
      [
        workspaceListProgramTyped,
        workspaceCreateProgramTyped,
        workspaceDetailProgramTyped,
        workspaceUpdateProgramTyped,
        workspaceDeletionStateProgramTyped,
        workspaceReopenProgramTyped,
        workspaceBootstrapProgramTyped,
        workspaceClaimProgramTyped,
        workspaceReorderProgramTyped,
        agentListProgramTyped,
        agentCreateProgramTyped,
        agentDetailProgramTyped,
        agentRemoveProgramTyped,
        agentPresentationProgramTyped,
        agentProjectProgramTyped,
        agentLeadProgramTyped,
        invitationListProgramTyped,
        invitationCreateProgramTyped,
        invitationRevokeProgramTyped,
        memberListProgramTyped,
        projectCreateProgramTyped,
        projectDetailProgramTyped,
        projectUpdateProgramTyped,
        projectDeleteProgramTyped,
        projectMemberListProgramTyped,
        projectMemberSetProgramTyped,
        projectMemberRemoveProgramTyped,
        projectVisibilityProgramTyped,
        projectReorderProgramTyped,
      ].every((typed) => typed === true)
    ).toBe(true)
  })

  test('exported workspace route programs carry explicit Effect<A, E, R> types', () => {
    expect([addressTurnTyped, listTurnsTyped, cancelTurnTyped, deviceSyncTyped]).toEqual([
      true,
      true,
      true,
      true,
    ])
    expect([
      accountAgentsTyped,
      accountAgentLookupTyped,
      marketplaceCatalogTyped,
      marketplaceInstallationsListTyped,
      marketplaceInstallTyped,
      marketplaceInstallationTyped,
      restoreProjectTyped,
      taskActionTyped,
      taskDetailTyped,
      taskUpdateTyped,
    ]).toEqual([true, true, true, true, true, true, true, true, true, true])
  })
})
