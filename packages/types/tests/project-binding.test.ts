import { describe, expect, test } from 'bun:test'

import { decodeProjectFolder } from '../src/dev-runtime'
import { sshFolderHostId } from '../src/machine-host'
import {
  executionLocationIcon,
  executionLocationLabel,
  isCustomProjectIcon,
  planProjectInstances,
  projectIconPresentation,
  projectInstanceRowId,
  resolveProjectInstance,
  type ProjectInstance,
} from '../src/project-binding'
import type { ProjectFolder } from '../src/project-folders'

const projectId = '00000000-0000-4000-8000-00000000000a'
const otherProjectId = '00000000-0000-4000-8000-00000000000b'
const addedAt = '2026-12-02T12:00:00.000Z'

const folder = (
  id: string,
  hostId: ProjectFolder['hostId'],
  path: string,
  more: Partial<ProjectFolder> = {}
): ProjectFolder => ({
  id,
  projectId,
  hostId,
  path,
  addedAt,
  ...(hostId === 'local' ? { repoId: `repo-${id}` } : { rootId: `root-${id}` }),
  ...more,
})

// The multi-folder project adea#316 allowed: two checkouts here, one on an SSH machine, all of
// one repository.
const mainFolder = folder('f-main', 'local', '/work/adea')
const second = folder('f-second', 'local', '/work/adea-docs')
const devbox = folder('f-devbox', sshFolderHostId('devbox'), '/srv/adea')

describe('planProjectInstances', () => {
  test('splits a multi-folder project into one instance per host and folder', () => {
    const plan = planProjectInstances({
      folders: [devbox, second, mainFolder],
      stored: [],
      mainRepoIds: new Map([[projectId, 'repo-f-main']]),
    })
    expect(plan.changed).toBe(true)
    expect(plan.conflicts).toEqual([])
    expect(
      plan.instances.map(({ instanceId, folderId, hostId, path, main }) => ({
        instanceId,
        folderId,
        hostId,
        path,
        main,
      }))
    ).toEqual([
      {
        instanceId: 'f-devbox',
        folderId: 'f-devbox',
        hostId: 'ssh:devbox',
        path: '/srv/adea',
        main: false,
      },
      {
        instanceId: 'f-second',
        folderId: 'f-second',
        hostId: 'local',
        path: '/work/adea-docs',
        main: false,
      },
      // The main folder keeps the project id: its sessions, layouts and history are untouched.
      {
        instanceId: projectId,
        folderId: 'f-main',
        hostId: 'local',
        path: '/work/adea',
        main: true,
      },
    ])
    expect(plan.instances.every((instance) => instance.projectId === projectId)).toBe(true)
  })

  test('is idempotent, and a rollback that deleted the record plans the same ids', () => {
    const input = {
      folders: [mainFolder, second, devbox],
      mainRepoIds: new Map([[projectId, 'repo-f-main']]),
    }
    const first = planProjectInstances({ ...input, stored: [] })
    const again = planProjectInstances({ ...input, stored: first.instances })
    expect(again.changed).toBe(false)
    expect(again.instances).toEqual(first.instances)
    // Rolled back (the record is gone, the folders are as an older build left them) and forward.
    expect(planProjectInstances({ ...input, stored: [] }).instances).toEqual(first.instances)
  })

  test('migrates folders on an offline machine from the stored folders alone', () => {
    // Nothing here reads the machine: an unreachable host's folder is planned like any other.
    const plan = planProjectInstances({ folders: [devbox], stored: [] })
    expect(plan.instances).toEqual([
      {
        instanceId: projectId,
        projectId,
        folderId: 'f-devbox',
        hostId: 'ssh:devbox',
        path: '/srv/adea',
        main: true,
        rootId: 'root-f-devbox',
      },
    ])
  })

  test('the same repository on two hosts is two instances, even at the same path', () => {
    const here = folder('f-here', 'local', '/srv/adea', { repoIdentity: 'gitlab.com/a/b' })
    const there = folder('f-there', sshFolderHostId('devbox'), '/srv/adea', {
      repoIdentity: 'gitlab.com/a/b',
    })
    const plan = planProjectInstances({ folders: [here, there], stored: [] })
    expect(plan.instances.map((instance) => [instance.instanceId, instance.hostId])).toEqual([
      [projectId, 'local'],
      ['f-there', 'ssh:devbox'],
    ])
  })

  test('ambiguous bindings are conflicts, never merged or read as local', () => {
    const duplicate = folder('f-dup', sshFolderHostId('devbox'), '/srv/adea')
    const unreadable = { ...folder('f-bad', 'local', '/x'), hostId: 'ssh:a:b' as never }
    const plan = planProjectInstances({ folders: [devbox, duplicate, unreadable], stored: [] })
    expect(plan.instances.map((instance) => instance.folderId)).toEqual(['f-devbox'])
    expect(plan.conflicts).toEqual([
      { projectId, folderId: 'f-dup', reason: 'duplicate_location' },
      { projectId, folderId: 'f-bad', reason: 'unknown_host' },
    ])
  })

  test('ids never move: a removed folder takes its instance, a new one gets its own id', () => {
    const first = planProjectInstances({ folders: [mainFolder, devbox], stored: [] }).instances
    const later = planProjectInstances({
      folders: [devbox, folder('f-new', 'local', '/work/new')],
      stored: first,
    })
    // The main folder left; the project id does not jump onto the devbox folder's sessions.
    expect(later.instances.map((instance) => [instance.instanceId, instance.main])).toEqual([
      ['f-devbox', false],
      ['f-new', false],
    ])
  })

  test('a moved root moves the path, never the id or host', () => {
    const first = planProjectInstances({ folders: [mainFolder], stored: [] }).instances
    const moved = planProjectInstances({
      folders: [{ ...mainFolder, path: '/moved/adea' }],
      stored: first,
    })
    expect(moved.changed).toBe(true)
    expect(moved.instances[0]).toMatchObject({ instanceId: projectId, path: '/moved/adea' })
  })

  test('projects are planned on their own', () => {
    const other = { ...folder('f-other', 'local', '/work/other'), projectId: otherProjectId }
    const plan = planProjectInstances({ folders: [mainFolder, other], stored: [] })
    expect(plan.instances.map((instance) => instance.instanceId)).toEqual([
      projectId,
      otherProjectId,
    ])
  })
})

describe('resolveProjectInstance', () => {
  const instances: ProjectInstance[] = [
    ...planProjectInstances({ folders: [mainFolder, second, devbox], stored: [] }).instances,
  ]

  test('a session in a repository resolves to that folder', () => {
    const resolved = resolveProjectInstance(instances, { projectId, repoId: 'repo-f-second' })
    expect(resolved).toMatchObject({ kind: 'resolved', instance: { folderId: 'f-second' } })
  })

  test('a root resolves on its machine, and a path alone is ambiguous across hosts', () => {
    expect(resolveProjectInstance(instances, { projectId, rootId: 'root-f-devbox' })).toMatchObject(
      {
        kind: 'resolved',
        instance: { hostId: 'ssh:devbox' },
      }
    )
    const twin = folder('f-twin', 'local', '/srv/adea')
    const withTwin = planProjectInstances({ folders: [devbox, twin], stored: [] }).instances
    expect(resolveProjectInstance(withTwin, { projectId, path: '/srv/adea' }).kind).toBe(
      'ambiguous'
    )
    expect(
      resolveProjectInstance(withTwin, { projectId, hostId: 'ssh:devbox', path: '/srv/adea' })
    ).toMatchObject({ kind: 'resolved', instance: { folderId: 'f-devbox' } })
  })

  test('no fallback: an unknown repository is missing and a bare ref is ambiguous', () => {
    expect(resolveProjectInstance(instances, { projectId, repoId: 'repo-gone' }).kind).toBe(
      'missing'
    )
    expect(resolveProjectInstance(instances, { projectId }).kind).toBe('ambiguous')
    // A remote path never resolves to this computer's folder.
    expect(
      resolveProjectInstance(instances, { projectId, hostId: 'local', path: '/srv/adea' }).kind
    ).toBe('missing')
  })

  test('row ids keep the project id for the main instance', () => {
    expect(instances.map(projectInstanceRowId)).toEqual([
      projectId,
      'instance:f-second',
      'instance:f-devbox',
    ])
  })
})

describe('execution location icon', () => {
  test('cloud wins over the OS, the OS is the host-reported one, else generic', () => {
    expect(executionLocationIcon({ kind: 'cloud', os: 'linux' })).toBe('cloud')
    expect(executionLocationIcon({ kind: 'server', os: 'linux' })).toBe('linux')
    expect(executionLocationIcon({ os: 'darwin' })).toBe('macos')
    expect(executionLocationIcon({ os: 'macOS' })).toBe('macos')
    expect(executionLocationIcon({ os: 'win32' })).toBe('windows')
    expect(executionLocationIcon({ kind: 'server' })).toBe('machine')
    expect(executionLocationIcon({ os: 'freebsd' })).toBe('machine')
  })

  test('a custom icon is never replaced; the default follows the location', () => {
    expect(isCustomProjectIcon('rocket')).toBe(true)
    expect(isCustomProjectIcon('folder')).toBe(false)
    expect(isCustomProjectIcon(undefined)).toBe(false)
    expect(projectIconPresentation('rocket', 'linux')).toEqual({
      kind: 'custom',
      iconKey: 'rocket',
    })
    expect(projectIconPresentation('folder', 'cloud')).toEqual({ kind: 'automatic', icon: 'cloud' })
    // Reset to automatic stores the default key, which reads as automatic again.
    expect(projectIconPresentation('', 'macos')).toEqual({ kind: 'automatic', icon: 'macos' })
    expect(projectIconPresentation(undefined, undefined)).toEqual({ kind: 'default' })
  })

  test('the tooltip names the machine, its OS, the folder and reachability', () => {
    expect(
      executionLocationLabel({
        title: 'devbox',
        os: 'linux',
        path: '/srv/adea',
        reach: 'unreachable',
      })
    ).toBe('devbox · Linux · /srv/adea · unreachable')
    expect(executionLocationLabel({ title: 'This computer', path: '/work/adea' })).toBe(
      'This computer · /work/adea'
    )
  })
})

describe('ProjectFolder reply', () => {
  test('carries an instance id, and decodes without one from an older host', () => {
    expect(decodeProjectFolder({ ...mainFolder, instanceId: projectId })).toMatchObject({
      instanceId: projectId,
    })
    expect(decodeProjectFolder(mainFolder)).toEqual(mainFolder)
    expect(() => decodeProjectFolder({ ...mainFolder, instanceId: '' })).toThrow()
  })
})
