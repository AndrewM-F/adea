// Compile-time negatives for the Control Plane identifier helpers. Nothing here runs: the
// unit test in tests/unit/control-plane-identifier-types.test.ts compiles this directory and
// expects an error exactly on each line tagged `expect-error`, with that code and no other.
//
// Typed IDs (a branded `wsp_` / `prj_` type and Adea UUIDs kept apart from them) are not in the
// types yet, so this fixture pins only what the current signatures already reject.
import type { AgentHqDatabase } from '../../src/connection'
import {
  type ControlPlaneScopeIds,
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

const scope: ControlPlaneScopeIds = { workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG' }
scope.workspaceId = 'wsp_01JABCDEF0123456789ABCDEFH' // expect-error TS2540
