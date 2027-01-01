import { describe, expect, test } from 'bun:test'

import {
  transitionDesktopWorkspaceIdentity,
  withListedWorkspaces,
  type DesktopWorkspaceBootstrap,
} from '../src/lib/desktop-workspace-session'

type Workspace = DesktopWorkspaceBootstrap['workspaces'][number]

const accents = ['violet', 'blue', 'green', 'amber', 'cyan', 'pink'] as const
const imageLogo = `data:image/png;base64,${'A'.repeat(1024)}`

function makeWorkspace(index: number): Workspace {
  return {
    accent: index % 7 === 0 ? null : accents[index % accents.length]!,
    canArchive: index !== 0,
    canDelete: index !== 0,
    canEdit: true,
    id: `ws-${String(index).padStart(4, '0')}`,
    isPersonal: index === 0,
    logo:
      index % 17 === 0
        ? { kind: 'image', value: imageLogo }
        : { kind: 'icon', value: `icon-${index % 16}` },
    name: `Workspace ${index}`,
    scene: index % 2 === 0 ? 'home' : 'work',
    sortOrder: index,
    updatedAt: new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString(),
    version: 1,
  }
}

function makeState(count: number, activeIndex: number): DesktopWorkspaceBootstrap {
  const workspaces = Array.from({ length: count }, (_, index) => makeWorkspace(index))
  return {
    accountLabel: 'Ann',
    temporary: false,
    temporaryCredential: 'device-secret-that-must-not-be-serialized',
    temporaryCredentialPersisted: true,
    userId: 'ann',
    workspace: workspaces[activeIndex]!,
    workspaces,
  }
}

function cloneList(workspaces: readonly Workspace[]): Workspace[] {
  return JSON.parse(JSON.stringify(workspaces)) as Workspace[]
}

function countingList(workspaces: Workspace[]) {
  let indexReads = 0
  const listed = new Proxy(workspaces, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property)) indexReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return { listed, indexReads: () => indexReads }
}

function poisonedList(workspace: Workspace): Workspace {
  return {
    ...workspace,
    toJSON() {
      throw new Error('workspace state must not be serialized')
    },
  }
}

describe('desktop workspace list projection', () => {
  test('an unchanged refresh keeps the exact state and never serializes workspaces', () => {
    const state = makeState(64, 16)
    const listed = state.workspaces.map(poisonedList)
    const current = { ...state, workspaces: state.workspaces.map(poisonedList) }

    expect(withListedWorkspaces(current, listed)).toBe(current)
    expect(withListedWorkspaces(current, current.workspaces)).toBe(current)
  })

  test('every workspace field and logo change produces a fresh projection', () => {
    const state = makeState(16, 0)
    const changes: Array<[string, (workspace: Workspace) => Workspace]> = [
      ['name', (workspace) => ({ ...workspace, name: 'Renamed' })],
      ['accent', (workspace) => ({ ...workspace, accent: 'pink' })],
      ['scene', (workspace) => ({ ...workspace, scene: 'work' })],
      ['sortOrder', (workspace) => ({ ...workspace, sortOrder: 99 })],
      ['updatedAt', (workspace) => ({ ...workspace, updatedAt: '2026-08-02T00:00:00.000Z' })],
      ['version', (workspace) => ({ ...workspace, version: 2 })],
      ['canDelete', (workspace) => ({ ...workspace, canDelete: true })],
      ['canArchive', (workspace) => ({ ...workspace, canArchive: true })],
      ['canEdit', (workspace) => ({ ...workspace, canEdit: false })],
      ['isPersonal', (workspace) => ({ ...workspace, isPersonal: false })],
      ['deletionPending', (workspace) => ({ ...workspace, deletionPending: true })],
      ['tasksReadOnly', (workspace) => ({ ...workspace, tasksReadOnly: true })],
      ['logo kind', (workspace) => ({ ...workspace, logo: { kind: 'home' } })],
      [
        'logo value',
        (workspace) => ({
          ...workspace,
          logo: { kind: 'image', value: `${imageLogo.slice(0, -1)}B` },
        }),
      ],
    ]
    for (const [field, change] of changes) {
      const listed = cloneList(state.workspaces)
      listed[0] = change(listed[0]!)
      const next = withListedWorkspaces(state, listed)
      expect(next, field).not.toBe(state)
      expect(next.workspace, field).toEqual(listed[0])
      expect(next.workspaces, field).toBe(listed)
    }
  })

  test('an optional field omitted versus undefined stays equal, like the API projection', () => {
    const base = makeWorkspace(3)
    const withoutKey = { ...base }
    delete withoutKey.canEdit
    const withUndefined = { ...base, canEdit: undefined }
    const state: DesktopWorkspaceBootstrap = {
      accountLabel: null,
      temporary: true,
      temporaryCredential: null,
      temporaryCredentialPersisted: false,
      workspace: base,
      workspaces: [withUndefined],
    }

    expect(withListedWorkspaces(state, [withoutKey])).toBe(state)
  })

  test('the active workspace stays open, then the first personal workspace, then the first listed', () => {
    const state = makeState(4, 2)
    const personal = { ...makeWorkspace(10), id: 'personal', isPersonal: true }
    const other = { ...makeWorkspace(11), id: 'other', isPersonal: false }

    expect(withListedWorkspaces(state, [other, state.workspace!, personal]).workspace?.id).toBe(
      state.workspace!.id
    )
    expect(withListedWorkspaces(state, [other, personal]).workspace?.id).toBe('personal')
    const notPersonal = { ...state.workspaces[0]!, isPersonal: false }
    expect(withListedWorkspaces(state, [other, notPersonal]).workspace?.id).toBe('other')
    expect(withListedWorkspaces(state, []).workspace).toBeNull()
  })

  test('a listed refresh preserves session fields and does not mutate the previous state', () => {
    const state = makeState(8, 2)
    const previous = JSON.stringify(state.workspaces)
    const listed = cloneList(state.workspaces)
    listed[2] = { ...listed[2]!, name: 'Renamed' }

    const next = withListedWorkspaces(state, listed)
    expect(next.accountLabel).toBe(state.accountLabel)
    expect(next.temporary).toBe(state.temporary)
    expect(next.temporaryCredential).toBe('device-secret-that-must-not-be-serialized')
    expect(next.temporaryCredentialPersisted).toBe(state.temporaryCredentialPersisted)
    expect(next.userId).toBe(state.userId)
    expect(Object.keys(next).toSorted()).toEqual(Object.keys(state).toSorted())
    expect(JSON.stringify(state.workspaces)).toBe(previous)

    const local = { ...state, deviceLocal: true }
    expect(withListedWorkspaces(local, [])).toBe(local)
  })

  test('an update stops at the changed workspace instead of serializing or rescanning the list', () => {
    const state = makeState(128, 0)
    const listed = cloneList(state.workspaces)
    listed[0] = { ...listed[0]!, name: 'Renamed', version: 2 }
    const tracked = countingList(listed)

    const next = withListedWorkspaces(state, tracked.listed)
    expect(next).not.toBe(state)
    expect(next.workspace).toBe(listed[0])
    expect(tracked.indexReads()).toBeLessThanOrEqual(4)
  })

  test('an archived active workspace falls back in one bounded pass', () => {
    const state = makeState(128, 20)
    const personalIndex = 126
    const listed = cloneList(
      state.workspaces.filter((_: Workspace, index: number) => index !== 20)
    ).map((workspace, index) => ({ ...workspace, isPersonal: index === personalIndex }))
    const tracked = countingList(listed)

    const next = withListedWorkspaces(state, tracked.listed)
    expect(next.workspace).toBe(listed[personalIndex])
    expect(tracked.indexReads()).toBeLessThanOrEqual(listed.length + 2)
  })
})

describe('desktop workspace identity transition invalidation', () => {
  test('small and large workspace id lists invalidate each non-empty id once in order', () => {
    const currentSession = {
      credential: 'previous-credential',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: 'session',
    }
    const nextSession = { ...currentSession, credential: 'next-credential' }

    for (const workspaceIds of [
      ['ws-b', null, undefined, '', 'ws-a', 'ws-b', 'ws-a'],
      [
        'ws-0',
        'ws-1',
        'ws-0',
        'ws-2',
        'ws-1',
        'ws-3',
        null,
        'ws-4',
        'ws-2',
        'ws-5',
        'ws-0',
        undefined,
        'ws-6',
        'ws-7',
        'ws-3',
      ],
    ]) {
      const events: string[] = []
      expect(
        transitionDesktopWorkspaceIdentity({
          currentSession,
          nextSession,
          workspaceIds,
          invalidateWorkspace: (workspaceId) => events.push(`invalidate:${workspaceId}`),
          retireWorkspace: () => events.push('retire'),
          setSession: () => events.push('session'),
        })
      ).toBeTrue()
      const expected = [
        ...new Set(
          workspaceIds.filter((workspaceId): workspaceId is string => Boolean(workspaceId))
        ),
      ].map((workspaceId) => `invalidate:${workspaceId}`)
      expect(events).toEqual([...expected, 'retire', 'session'])
    }
  })
})
