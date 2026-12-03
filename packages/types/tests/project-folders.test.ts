import { describe, expect, test } from 'bun:test'

import { decodeDevReply, devOperationDecoders } from '../src/dev-runtime'
import { sshFolderHostId } from '../src/machine-host'
import {
  canonicalGitRemoteKey,
  parseGitRemoteConfig,
  projectFolderAlsoOn,
  projectFolderKey,
  projectFolderTarget,
  repositoryIdentityOf,
  resolveProjectFolder,
  type ProjectFolder,
} from '../src/project-folders'

const projectId = '00000000-0000-4000-8000-00000000000a'
const otherProjectId = '00000000-0000-4000-8000-00000000000b'
const observedAt = '2026-12-02T12:00:00.000Z'
const requestId = '00000000-0000-4000-8000-000000000004'

const local: ProjectFolder = {
  id: 'f-local',
  projectId,
  hostId: 'local',
  path: '/work/adea',
  repoId: 'repo-1',
  repoIdentity: 'gitlab.com/adea-ai/ade/adea',
  addedAt: observedAt,
}
const remote: ProjectFolder = {
  id: 'f-remote',
  projectId,
  hostId: sshFolderHostId('omarchy'),
  path: '/work/adea',
  rootId: 'root-1',
  repoIdentity: 'gitlab.com/adea-ai/ade/adea',
  addedAt: observedAt,
}
const docs: ProjectFolder = {
  id: 'f-docs',
  projectId,
  hostId: sshFolderHostId('omarchy'),
  path: '/work/docs',
  rootId: 'root-2',
  addedAt: observedAt,
}
const foreign: ProjectFolder = { ...local, id: 'f-foreign', projectId: otherProjectId }

describe('resolveProjectFolder', () => {
  const folders = [local, remote, docs, foreign]

  test('a folder id names that folder of the project, or nothing', () => {
    expect(resolveProjectFolder(folders, { projectId, folderId: 'f-remote' })).toEqual({
      kind: 'resolved',
      folder: remote,
    })
    expect(resolveProjectFolder(folders, { projectId, folderId: 'f-foreign' })).toEqual({
      kind: 'missing',
    })
    expect(
      resolveProjectFolder(folders, { projectId, folderId: 'f-remote', hostId: 'local' })
    ).toEqual({ kind: 'missing' })
  })

  test('a path on two hosts is ambiguous, never read as this computer', () => {
    const resolution = resolveProjectFolder(folders, { projectId, path: '/work/adea' })
    expect(resolution.kind).toBe('ambiguous')
    expect(projectFolderTarget(resolution)).toBeUndefined()
  })

  test('a host and a path name one folder', () => {
    const resolution = resolveProjectFolder(folders, {
      projectId,
      hostId: sshFolderHostId('omarchy'),
      path: '/work/adea',
    })
    expect(resolution).toEqual({ kind: 'resolved', folder: remote })
    expect(projectFolderTarget(resolution)).toEqual({
      kind: 'machine',
      folder: remote,
      rootId: 'root-1',
      machine: 'omarchy',
    })
  })

  test('a host with two folders is ambiguous without a path', () => {
    expect(
      resolveProjectFolder(folders, { projectId, hostId: sshFolderHostId('omarchy') }).kind
    ).toBe('ambiguous')
    expect(
      resolveProjectFolder(folders, { projectId, hostId: sshFolderHostId('studio') }).kind
    ).toBe('missing')
    expect(resolveProjectFolder(folders, { projectId, hostId: 'ssh:' as never }).kind).toBe(
      'missing'
    )
  })

  test('a bare project ref names its only folder', () => {
    expect(resolveProjectFolder([local], { projectId })).toEqual({
      kind: 'resolved',
      folder: local,
    })
    expect(resolveProjectFolder([], { projectId })).toEqual({ kind: 'missing' })
    expect(resolveProjectFolder(folders, { projectId }).kind).toBe('ambiguous')
  })

  test('a local folder runs in its repository; a remote folder never gets a local path', () => {
    expect(projectFolderTarget({ kind: 'resolved', folder: local })).toEqual({
      kind: 'local',
      folder: local,
      repoId: 'repo-1',
      path: '/work/adea',
    })
    const { rootId: _root, ...rootless } = remote
    expect(projectFolderTarget({ kind: 'resolved', folder: rootless })).toBeUndefined()
    expect(
      projectFolderTarget({
        kind: 'resolved',
        folder: { ...local, hostId: 'device:node-1', repoId: undefined } as ProjectFolder,
      })
    ).toBeUndefined()
  })

  test('a folder on a directly paired machine runs in that machine, by its own path', () => {
    const peer = {
      ...local,
      id: 'f-peer',
      hostId: 'direct:2b1c9f5e-0d4a-4c11-8e2a-0a1b2c3d4e5f',
      path: '/Users/me/adea',
      repoId: undefined,
    } as ProjectFolder
    expect(projectFolderTarget({ kind: 'resolved', folder: peer })).toEqual({
      kind: 'peer',
      folder: peer,
      machineId: '2b1c9f5e-0d4a-4c11-8e2a-0a1b2c3d4e5f',
      path: '/Users/me/adea',
    })
  })
})

describe('repository identity', () => {
  test('SSH, SCP and HTTPS spellings of one repository share a key', () => {
    const key = 'gitlab.com/adea-ai/ade/adea'
    expect(canonicalGitRemoteKey('git@gitlab.com:adea-ai/ade/adea.git')).toBe(key)
    expect(canonicalGitRemoteKey('https://gitlab.com/Adea-AI/ade/adea')).toBe(key)
    expect(canonicalGitRemoteKey('https://user:secret@gitlab.com/adea-ai/ade/adea.git/')).toBe(key)
    expect(canonicalGitRemoteKey('ssh://git@gitlab.com:2222/adea-ai/ade/adea.git')).toBe(key)
  })

  test('a remote that names no host has no key', () => {
    expect(canonicalGitRemoteKey('/srv/git/adea.git')).toBeUndefined()
    expect(canonicalGitRemoteKey('C:/repos/adea')).toBeUndefined()
    expect(canonicalGitRemoteKey('')).toBeUndefined()
    expect(canonicalGitRemoteKey('https://gitlab.com/adea')).toBeUndefined()
  })

  test('origin is preferred, then upstream, then other remotes by name', () => {
    expect(
      repositoryIdentityOf([
        { name: 'fork', url: 'git@github.com:me/adea.git' },
        { name: 'origin', url: 'git@gitlab.com:adea-ai/ade/adea.git' },
      ])
    ).toBe('gitlab.com/adea-ai/ade/adea')
    expect(
      repositoryIdentityOf([
        { name: 'zeta', url: 'git@github.com:z/adea.git' },
        { name: 'upstream', url: 'git@github.com:u/adea.git' },
      ])
    ).toBe('github.com/u/adea')
    expect(
      repositoryIdentityOf([
        { name: 'origin', url: '/srv/git/adea.git' },
        { name: 'b', url: 'git@github.com:b/adea.git' },
      ])
    ).toBe('github.com/b/adea')
    expect(repositoryIdentityOf([])).toBeUndefined()
  })

  test('git config remote lines parse into remotes', () => {
    expect(
      parseGitRemoteConfig(
        'remote.origin.url git@gitlab.com:a/b.git\nremote.my.fork.url https://github.com/c/d\nnoise\n'
      )
    ).toEqual([
      { name: 'origin', url: 'git@gitlab.com:a/b.git' },
      { name: 'my.fork', url: 'https://github.com/c/d' },
    ])
  })

  test('the same repository on another host is named, once per host', () => {
    expect(projectFolderAlsoOn([local, remote, docs], local)).toEqual([sshFolderHostId('omarchy')])
    expect(projectFolderAlsoOn([local, remote, docs], remote)).toEqual(['local'])
    expect(projectFolderAlsoOn([local, remote, docs], docs)).toEqual([])
    expect(projectFolderKey(local)).not.toBe(projectFolderKey(remote))
  })
})

const reply = (operation: string, value: unknown) => ({
  schemaVersion: 1,
  operation,
  requestId,
  ok: true,
  value,
  observedAt,
})

describe('project folder ops', () => {
  test('folder replies decode, and a remote folder may not claim a repository binding', () => {
    expect(() =>
      decodeDevReply(
        reply('dev.project.folderList', { items: [local, remote], observedAt }),
        'dev.project.folderList'
      )
    ).not.toThrow()
    expect(() =>
      decodeDevReply(reply('dev.project.folderAdd', remote), 'dev.project.folderAdd')
    ).not.toThrow()
    expect(() =>
      decodeDevReply(
        reply('dev.project.folderRemove', { ...remote, repoId: 'repo-1' }),
        'dev.project.folderRemove'
      )
    ).toThrow()
    expect(() =>
      decodeDevReply(
        reply('dev.project.folderAdd', { ...local, rootId: 'root-1' }),
        'dev.project.folderAdd'
      )
    ).toThrow()
    expect(() =>
      decodeDevReply(
        reply('dev.project.folderAdd', { ...local, extra: true }),
        'dev.project.folderAdd'
      )
    ).toThrow()
  })

  test('request bodies are checked', () => {
    expect(devOperationDecoders['dev.project.folderList'].request({})).toEqual({})
    expect(
      devOperationDecoders['dev.project.folderAdd'].request({ projectId, machineRootId: 'root-1' })
    ).toEqual({ projectId, machineRootId: 'root-1' })
    expect(() =>
      devOperationDecoders['dev.project.folderAdd'].request({ projectId, path: '/etc' })
    ).toThrow()
    expect(() =>
      devOperationDecoders['dev.project.folderRemove'].request({ projectId, folderId: '' })
    ).toThrow()
  })
})
