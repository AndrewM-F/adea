// Compile-time checks for the typed Adea identifiers. Nothing here runs. The unit test in
// tests/identifiers.test.ts compiles this directory and requires a clean compile: every
// `@ts-expect-error` line must be an error, and no other line may be one.
import {
  type AgentId,
  type DeviceId,
  parseProjectId,
  parseWorkspaceId,
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from '../../src/identifiers'

declare const workspaceId: WorkspaceId
declare const projectId: ProjectId
declare const agentId: AgentId
declare const deviceId: DeviceId
declare const userId: UserId
declare const raw: string

// Accepted: a brand is assignable to itself, and a parser produces it.
const sameKind: WorkspaceId = workspaceId
const parsed: WorkspaceId = parseWorkspaceId(raw)
const asString: string = workspaceId
void sameKind
void parsed
void asString

// @ts-expect-error a WorkspaceId is not a ProjectId
const crossKind: ProjectId = workspaceId
// @ts-expect-error a ProjectId is not a WorkspaceId
const crossKindBack: WorkspaceId = projectId
// @ts-expect-error a plain string is not a WorkspaceId until parsed
const unparsed: WorkspaceId = raw
// @ts-expect-error an AgentId is not a DeviceId
const agentAsDevice: DeviceId = agentId
// @ts-expect-error a UserId is not a WorkspaceId
const userAsWorkspace: WorkspaceId = userId
// @ts-expect-error a DeviceId is not a UserId
const deviceAsUser: UserId = deviceId
// @ts-expect-error parseProjectId takes a string, not a number
const reparsed = parseProjectId(42)
void crossKind
void crossKindBack
void unparsed
void agentAsDevice
void userAsWorkspace
void deviceAsUser
void reparsed
