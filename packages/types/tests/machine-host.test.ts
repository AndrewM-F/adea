import { describe, expect, test } from 'bun:test'

import { decodeDevReply } from '../src/dev-runtime'
import {
  deviceFolderHostId,
  directFolderHostId,
  folderHostForViewer,
  isFolderHostId,
  LOCAL_FOLDER_HOST_ID,
  parseFolderHostId,
  sshFolderHostId,
} from '../src/machine-host'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const observedAt = '2026-12-02T12:00:00.000Z'
const requestId = '00000000-0000-4000-8000-000000000004'

/** A one-item page reply to a list operation. */
const pageReply = (operation: string, item: Record<string, unknown>) => ({
  schemaVersion: 1,
  operation,
  requestId,
  ok: true,
  value: { items: [item], observedAt },
  observedAt,
})
const listReply = (item: Record<string, unknown>) => pageReply('dev.session.list', item)
const rootsReply = (item: Record<string, unknown>) => pageReply('dev.machine.roots', item)

describe('folder host ids', () => {
  test('each kind round-trips through its builder and the parser', () => {
    expect(parseFolderHostId(LOCAL_FOLDER_HOST_ID)).toEqual({ kind: 'local' })
    expect(parseFolderHostId(sshFolderHostId('devbox'))).toEqual({ kind: 'ssh', id: 'devbox' })
    expect(parseFolderHostId(directFolderHostId('box 1'))).toEqual({ kind: 'direct', id: 'box 1' })
    expect(directFolderHostId('box 1')).toBe('direct:box%201')
    expect(parseFolderHostId(deviceFolderHostId(scope.runtimeNodeId))).toEqual({
      kind: 'device',
      id: scope.runtimeNodeId,
    })
  })

  test('anything else is not a host id', () => {
    for (const value of [
      '',
      'ssh:',
      'remote:x',
      'local:x',
      'ssh:a:b',
      'ssh:%E0%A4%A',
      'ssh:box%0A',
      `ssh:${'x'.repeat(400)}`,
      7,
      null,
    ])
      expect(isFolderHostId(value)).toBe(false)
  })

  test('a viewer reads its own device as local and every other host as it is', () => {
    const own = deviceFolderHostId(scope.runtimeNodeId)
    expect(folderHostForViewer(own, scope.runtimeNodeId)).toBe('local')
    expect(folderHostForViewer(own, 'another-node')).toBe(own)
    expect(folderHostForViewer(sshFolderHostId('devbox'), scope.runtimeNodeId)).toBe('ssh:devbox')
  })
})

describe('sessions record their host and folder', () => {
  const session = {
    id: '00000000-0000-4000-8000-000000000040',
    scope,
    projectId: '00000000-0000-4000-8000-000000000020',
    repoId: '00000000-0000-4000-8000-000000000030',
    worktreeId: '00000000-0000-4000-8000-000000000050',
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }

  test('a session from before hosts were recorded still decodes', () => {
    expect(decodeDevReply(listReply(session))).toEqual(listReply(session))
  })

  test('a new session carries its host id and folder path', () => {
    const recorded = {
      ...session,
      hostId: deviceFolderHostId(scope.runtimeNodeId),
      folderPath: '/Users/me/code/adea',
    }
    expect(decodeDevReply(listReply(recorded))).toEqual(listReply(recorded))
  })

  test('a malformed host id or folder path is refused', () => {
    expect(() => decodeDevReply(listReply({ ...session, hostId: 'elsewhere' }))).toThrow(
      'expected a folder host id'
    )
    expect(() => decodeDevReply(listReply({ ...session, folderPath: '' }))).toThrow()
    expect(() => decodeDevReply(listReply({ ...session, folderPath: '/a\nb' }))).toThrow(
      'expected a path without control characters'
    )
  })
})

describe('location roots carry their machine as a host id', () => {
  const root = {
    id: '00000000-0000-4000-8000-000000000060',
    machine: 'devbox',
    path: '/home/me/code',
    label: 'code',
    addedAt: observedAt,
    runtimeSessionId: '00000000-0000-4000-8000-000000000061',
  }

  test('with or without the host id', () => {
    expect(decodeDevReply(rootsReply(root))).toEqual(rootsReply(root))
    const hosted = { ...root, hostId: sshFolderHostId('devbox') }
    expect(decodeDevReply(rootsReply(hosted))).toEqual(rootsReply(hosted))
    expect(() => decodeDevReply(rootsReply({ ...root, hostId: 'devbox' }))).toThrow(
      'expected a folder host id'
    )
  })
})
