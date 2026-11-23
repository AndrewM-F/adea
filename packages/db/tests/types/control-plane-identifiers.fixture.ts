// Compile-time negatives for the Control Plane identifier helpers. Nothing here runs: the
// unit test in tests/unit/control-plane-identifier-types.test.ts compiles this directory and
// expects an error exactly on each line tagged `expect-error`, with that code and no other.
//
// The Control Plane identifiers are branded (`ControlPlaneWorkspaceId`, `ControlPlaneProjectId`) and
// the Adea identifiers from `@adea-ai/types` carry their own brands. The two namespaces are not
// assignable to each other, and that is pinned below.
import type { WorkspaceId } from '@adea-ai/types'

import type { AgentHqDatabase } from '../../src/connection'
import {
  type ControlPlaneProjectId,
  type ControlPlaneScopeIds,
  type ControlPlaneWorkspaceId,
  controlPlaneScopeIds,
  isControlPlaneIdentifier,
  mintControlPlaneIdentifier,
} from '../../src/control-plane-identifiers'

declare const database: AgentHqDatabase
declare const value: unknown

// Accepted by the signatures.
isControlPlaneIdentifier('wsp', value)
void mintControlPlaneIdentifier('prj', 0)
void controlPlaneScopeIds(database, { workspaceId: 'workspace-1', projectId: 'project-1' })

isControlPlaneIdentifier('org', value) // expect-error TS2345
mintControlPlaneIdentifier('usr') // expect-error TS2345
mintControlPlaneIdentifier('wsp', 'now') // expect-error TS2345
void controlPlaneScopeIds(database, { workspaceId: 42 }) // expect-error TS2322
void controlPlaneScopeIds(database, { projectId: 'project-1' }) // expect-error TS2741

const scope: ControlPlaneScopeIds = {
  workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG' as ControlPlaneWorkspaceId,
}
scope.workspaceId = 'wsp_01JABCDEF0123456789ABCDEFH' as ControlPlaneWorkspaceId // expect-error TS2540

declare const adeaWorkspace: WorkspaceId
declare const cpProject: ControlPlaneProjectId
declare function takesAdeaWorkspace(id: WorkspaceId): void
declare function takesControlPlaneWorkspace(id: ControlPlaneWorkspaceId): void
declare function takesControlPlaneProject(id: ControlPlaneProjectId): void
declare function takesScope(scope: ControlPlaneScopeIds): void

// A Control Plane workspace is not an Adea workspace, in either direction, and a project is not a workspace.
takesAdeaWorkspace(scope.workspaceId) // expect-error TS2345
takesControlPlaneWorkspace(adeaWorkspace) // expect-error TS2345
takesControlPlaneWorkspace(cpProject) // expect-error TS2345
takesControlPlaneProject(scope.workspaceId) // expect-error TS2345
takesScope({ workspaceId: adeaWorkspace }) // expect-error TS2322
