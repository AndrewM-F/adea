import { describe, expect, test } from 'bun:test'
import {
  agentBody,
  artifactBody,
  channelBody,
  marketplaceInstallBody,
  projectBody,
  relayPresenceBody,
  relayQueuedBody,
  simConfigurationBody,
  simDeniedBody,
  simGrantedBody,
  simUnavailableBody,
  taskBody,
  workspaceBody,
} from './contracts/route-family-fixtures'
import { runtimeNodeDeviceOnline } from '@adea-ai/api-client'
import { familyFixtures, familyProblems, familySchemas } from './contracts/route-families-encoded'

// Adea #286 R1/R2 and #287 A2: encoded contracts for the route families the client decodes.
// The live bodies are checked in the integration suites that call the routes (see the audit).
describe('route family encoded contracts', () => {
  test('the fixtures are the shapes the client types describe', () => {
    expect(familyProblems('workspace', familyFixtures.workspace)).toEqual([])
    expect(familyProblems('workspaceMembers', familyFixtures.workspaceMembers)).toEqual([])
    expect(familyProblems('projectList', familyFixtures.projectList)).toEqual([])
    expect(familyProblems('channelList', familyFixtures.channelList)).toEqual([])
    expect(familyProblems('runtimeNodes', familyFixtures.runtimeNodes)).toEqual([])
  })

  test('every family has a schema', () => {
    const families: string[] = Object.keys(familySchemas)
    expect(families.toSorted()).toEqual(
      [
        'agent',
        'archivedWorkspaces',
        'artifact',
        'artifactList',
        'artifactReference',
        'channel',
        'channelList',
        'marketplaceInstall',
        'marketplaceInstallation',
        'marketplaceUninstall',
        'project',
        'projectList',
        'relayPresence',
        'relayQueued',
        'runtimeDeviceOnline',
        'runtimeNodes',
        'simConfiguration',
        'simLaunch',
        'task',
        'workspace',
        'workspaceBootstrap',
        'workspaceArchive',
        'workspaceCreate',
        'workspaceDelete',
        'workspaceInvitation',
        'workspaceInvitationAccept',
        'workspaceInvitationCreate',
        'workspaceReopen',
        'workspaceUpdate',
        'workspaceLead',
        'workspaceMembers',
      ].toSorted()
    )
  })

  test('the client-typed example bodies conform to the encoded contracts', () => {
    expect(familyProblems('agent', agentBody)).toEqual([])
    expect(familyProblems('task', taskBody)).toEqual([])
    expect(familyProblems('channel', channelBody)).toEqual([])
    expect(familyProblems('artifact', artifactBody)).toEqual([])
    expect(familyProblems('workspace', workspaceBody)).toEqual([])
    expect(familyProblems('project', projectBody)).toEqual([])
    expect(familyProblems('marketplaceInstall', marketplaceInstallBody)).toEqual([])
    expect(familyProblems('simConfiguration', simConfigurationBody)).toEqual([])
    expect(familyProblems('simLaunch', simGrantedBody)).toEqual([])
    expect(familyProblems('simLaunch', simDeniedBody)).toEqual([])
    expect(familyProblems('simLaunch', simUnavailableBody)).toEqual([])
    expect(familyProblems('relayQueued', relayQueuedBody)).toEqual([])
    for (const status of ['online', 'offline', 'revoked', undefined] as const) {
      expect(familyProblems('runtimeDeviceOnline', runtimeNodeDeviceOnline(status))).toEqual([])
    }
    expect(familyProblems('relayPresence', relayPresenceBody)).toEqual([])
  })

  test('Agent detail permits optional memory capability and model profile without widening the shape', () => {
    const agent = { ...agentBody.agent, keepsMemory: true, modelProfileId: 'model_profile_1' }
    expect(familyProblems('agent', { agent })).toEqual([])
    expect(familyProblems('agent', { agent: { ...agent, keepsMemory: 'true' } })).toEqual([
      'agent.agent.keepsMemory: not a boolean',
    ])
    expect(familyProblems('agent', { agent: { ...agent, modelProfileId: null } })).toEqual([
      'agent.agent.modelProfileId: not a string',
    ])
    expect(familyProblems('agent', { agent: { ...agent, unexpected: true } })).toEqual([
      'agent.agent: unexpected key unexpected',
    ])
  })

  test('an unlisted key, including a serialized Effect tag, is a contract break', () => {
    expect(
      familyProblems('workspace', {
        ...familyFixtures.workspace,
        _tag: 'WorkspaceRouteCommandFailed',
      })
    ).toEqual(['workspace: unexpected key _tag'])
  })

  test('a field of the wrong type or outside its closed set is named', () => {
    const bad = {
      workspace: { ...familyFixtures.workspace.workspace, scene: 'loud' },
      agents: [],
      tasks: [],
    }
    expect(familyProblems('workspace', bad)).toEqual([
      'workspace.workspace.scene: not one of home|work',
    ])
    expect(familyProblems('projectList', [{ id: 'p', name: 'x' }])).toEqual(
      expect.arrayContaining(['projectList[0]: missing key accent'])
    )
  })
})
