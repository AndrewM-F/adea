import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Project } from '../../../packages/types/src/dev-runtime'
import { AgentHqApiClient } from '../../../packages/api-client/src/index'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { createLocalProjectAuthorization } from '../shell/src/local-agent/projects'
import { standInEngine } from './support/engine-stand-in'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const PROJECT = '00000000-0000-4000-8000-000000000111'
const OTHER = '00000000-0000-4000-8000-000000000222'
function setup() {
  let bindings: readonly Project[] = []
  const dataDir = mkdtempSync(join(tmpdir(), 'local-projects-'))
  dirs.push(dataDir)
  let now = Date.now(),
    networkCalls = 0,
    paused = false
  const identity = createDesktopIdentityAuthority({
    readSession: () => null,
    dataDir,
    now: () => now,
    verifier: {
      verifySession: async () => [OTHER],
      verifyNodeEligibility: async () => undefined,
    },
  })
  const workspaceId = identity.currentScope().workspaceId
  const credentialStore = createInMemoryVaultKeyStore()
  const local = () =>
    createDeviceLocalAgent({
      dataDir,
      credentialStore,
      host: () => undefined,
      roamTurns: standInEngine(),
      boundProjects: () => bindings,
      authorizeProjects: createLocalProjectAuthorization(identity, () => paused),
    })
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    client: 'desktop',
    fetchImpl: async () => {
      networkCalls++
      throw new Error('cloud is unavailable')
    },
  })
  client.useLocalAgent(workspaceId, local())
  return {
    identity,
    workspaceId,
    client,
    local,
    calls: () => networkCalls,
    bind: (projects: readonly Project[]) => {
      bindings = projects
    },
    advance: () => {
      now += 25 * 60 * 60 * 1000
    },
    pause: () => {
      paused = true
    },
  }
}

test('guest project metadata creates, reopens, edits and restores through the real API client without cloud', async () => {
  const s = setup()
  const first = await s.client.createProject(s.workspaceId, {
    id: PROJECT,
    name: 'Guest project',
    iconKey: 'folder',
  })
  expect(first.project.version).toBe(1)
  expect(first.project.workspaceId).toBe(s.workspaceId)
  expect(
    await s.client.createProject(s.workspaceId, {
      id: PROJECT,
      name: 'Guest project',
      iconKey: 'folder',
    })
  ).toEqual(first)
  s.client.useLocalAgent(s.workspaceId, s.local())
  expect(await s.client.listProjects(s.workspaceId)).toEqual([first.project])
  const edited = await s.client.updateProject(s.workspaceId, PROJECT, {
    name: 'Renamed',
    sourceKind: 'repository',
    accent: 'blue',
  })
  expect(edited.project.version).toBe(2)
  // A project takes a custom colour exactly as a workspace does; anything else is refused.
  const custom = await s.client.updateProject(s.workspaceId, PROJECT, { accent: '#3a7bd5' })
  expect(custom.project.accent).toBe('#3a7bd5')
  await expect(
    s.client.updateProject(s.workspaceId, PROJECT, { accent: 'teal' as never })
  ).rejects.toThrow()
  await s.client.updateProject(s.workspaceId, PROJECT, { accent: 'blue' })
  expect((await s.client.getProject(s.workspaceId, PROJECT)).project.name).toBe('Renamed')
  await s.client.archiveProject(s.workspaceId, PROJECT)
  expect(await s.client.listProjects(s.workspaceId)).toEqual([])
  const archived = await s.client.listArchivedProjects(s.workspaceId)
  expect(archived).toHaveLength(1)
  await expect(
    s.client.restoreProject(s.workspaceId, PROJECT, { confirmed: true, expectedVersion: 1 })
  ).rejects.toThrow()
  const restored = await s.client.restoreProject(s.workspaceId, PROJECT, {
    confirmed: true,
    expectedVersion: archived[0]!.version,
  })
  expect(restored.project.lifecycleState).toBe('active')
  await s.client.deleteProject(s.workspaceId, PROJECT)
  await expect(
    s.client.createProject(s.workspaceId, { id: PROJECT, name: 'Guest project', iconKey: 'folder' })
  ).rejects.toThrow()
  expect(await s.client.listProjects(s.workspaceId)).toEqual([])
  expect(s.calls()).toBe(0)
})

test('native authority rejects foreign workspace, expired selection and cleanup pause without leaking project data', async () => {
  const s = setup()
  await s.client.createProject(s.workspaceId, { id: PROJECT, name: 'Private', iconKey: 'folder' })
  // Call the native port directly: the renderer client registration is not the security gate.
  const port = s.local()
  const foreign = await port.request({ method: 'GET', path: `/v1/workspaces/${OTHER}/projects` })
  expect(foreign).toMatchObject({ handled: true, status: 403 })
  expect(JSON.stringify(foreign)).not.toContain('Private')
  await s.identity.selectWorkspace({
    workspaceId: OTHER,
    credential: { kind: 'temporary', credential: `adea_tmp_${'a'.repeat(43)}` },
  })
  expect(
    await port.request({ method: 'GET', path: `/v1/workspaces/${OTHER}/projects` })
  ).toMatchObject({ handled: true, status: 200, body: [] })
  s.advance()
  expect(
    await port.request({ method: 'GET', path: `/v1/workspaces/${OTHER}/projects` })
  ).toMatchObject({ handled: true, status: 403 })
  s.identity.useDeviceLocal()
  s.pause()
  expect(
    await port.request({ method: 'GET', path: `/v1/workspaces/${s.workspaceId}/projects` })
  ).toMatchObject({ handled: true, status: 403 })
  expect(s.calls()).toBe(0)
})

test('local project boundary refuses malformed bodies and unknown operations instead of falling through to cloud', async () => {
  const s = setup(),
    port = s.local(),
    path = `/v1/workspaces/${s.workspaceId}/projects`
  for (const body of [
    null,
    [],
    { name: '', iconKey: 'folder' },
    { name: 'x', iconKey: 'folder', id: '../other' },
    { name: 'x', iconKey: 'folder', sourceKind: 'cloud' },
  ])
    expect(await port.request({ method: 'POST', path, body })).toMatchObject({
      handled: true,
      status: 400,
    })
  await s.client.createProject(s.workspaceId, { id: PROJECT, name: 'Guest', iconKey: 'folder' })
  expect(await port.request({ method: 'GET', path: `${path}/${PROJECT}/members` })).toMatchObject({
    handled: true,
    status: 501,
  })
  await expect(s.client.updateProject(s.workspaceId, PROJECT, { name: ' ' })).rejects.toThrow()
  expect((await s.client.getProject(s.workspaceId, PROJECT)).project.version).toBe(1)
  expect(s.calls()).toBe(0)
})

test('scope changes while project admission awaits cannot commit to the retired workspace', async () => {
  const s = setup()
  await s.identity.selectWorkspace({
    workspaceId: OTHER,
    credential: { kind: 'temporary', credential: `adea_tmp_${'c'.repeat(43)}` },
  })
  const request = s.local().request({
    method: 'POST',
    path: `/v1/workspaces/${OTHER}/projects`,
    body: { id: PROJECT, name: 'Stale', iconKey: 'folder' },
  })
  s.identity.useDeviceLocal()
  expect(await request).toMatchObject({ handled: true, status: 403 })
  await s.identity.selectWorkspace({
    workspaceId: OTHER,
    credential: { kind: 'temporary', credential: `adea_tmp_${'c'.repeat(43)}` },
  })
  expect(
    await s.local().request({ method: 'GET', path: `/v1/workspaces/${OTHER}/projects` })
  ).toMatchObject({ handled: true, status: 200, body: [] })
})

test('pre-existing Core binding keeps its id and scope without resurrecting retired metadata', async () => {
  const s = setup()
  s.bind([
    {
      id: PROJECT,
      scope: s.identity.currentScope(),
      repoIds: ['repo'],
      lifecycle: 'ready',
      version: 1,
      repos: [
        { repoId: 'repo', rootBookmarkId: 'root', canonicalRoot: '/disposable/retained-repo' },
      ],
    },
  ])
  const projects = await s.client.listProjects(s.workspaceId)
  expect(projects).toHaveLength(1)
  expect(projects[0]).toMatchObject({
    id: PROJECT,
    workspaceId: s.workspaceId,
    name: 'retained-repo',
    sourceKind: 'repository',
  })
  await s.client.updateProject(s.workspaceId, PROJECT, { name: 'My preserved name' })
  s.client.useLocalAgent(s.workspaceId, s.local())
  expect((await s.client.getProject(s.workspaceId, PROJECT)).project.name).toBe('My preserved name')
  await s.client.archiveProject(s.workspaceId, PROJECT)
  expect(await s.client.listProjects(s.workspaceId)).toEqual([])
  await s.client.deleteProject(s.workspaceId, PROJECT)
  expect(await s.client.listArchivedProjects(s.workspaceId)).toEqual([])
  expect(s.calls()).toBe(0)
})
