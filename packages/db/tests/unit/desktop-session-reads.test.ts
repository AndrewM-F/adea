import { afterAll, describe, expect, test } from 'bun:test'

import { createDatabase, type AgentHqDatabase } from '../../src/connection'
import {
  resolveDesktopSessionWithMembershipAndEvents,
  resolveDesktopSessionWithMembershipAndScope,
  resolveDesktopSessionWithRoster,
} from '../../src/desktop-session-reads'

// What one joined answer means for the desktop: the integration suite proves the statement against
// PostgreSQL, these prove that a session is never mistaken for access to the workspace.

const connection = createDatabase('postgresql://app:secret@db.example.com:5432/agent_hq')
afterAll(() => connection.close())

const WORKSPACE = '00000000-0000-4000-8000-0000000000aa'
const ME = '00000000-0000-4000-8000-0000000000a1'
const OTHER = '00000000-0000-4000-8000-0000000000a2'
const LOOKUP = { credentialDigest: 'd'.repeat(64), now: 1_000, sessionId: 'session' } as never
const session = {
  credentialDigest: 'd'.repeat(64),
  email: 'me@example.com',
  expiresAt: new Date(9_000),
  providerExpiresAt: new Date(9_500),
  providerSessionId: 'provider',
  revokedAt: null,
  sessionId: 'session',
  userId: ME,
}

/** The real client for building statements, with a fixed answer in place of the server's rows. */
function answering(rows: readonly unknown[]): AgentHqDatabase {
  const query: object = new Proxy(Promise.resolve(rows), {
    get: (target, key) =>
      key in target
        ? (Reflect.get(target, key) as (...args: never[]) => unknown).bind(target)
        : () => query,
  })
  return new Proxy(connection.db, {
    get: (target, key) => (key === 'select' ? () => query : Reflect.get(target, key)),
  })
}

const access = (row: Record<string, unknown> = {}) => ({
  audited: false,
  controlPlaneWorkspaceId: 'wsp_01',
  deletionRequestedAt: null,
  eventsWaiting: false,
  liveWorkspaceId: WORKSPACE,
  role: 'member',
  session,
  userId: ME,
  workspaceId: WORKSPACE,
  ...row,
})
const NO_MEMBERSHIP = {
  controlPlaneWorkspaceId: null,
  liveWorkspaceId: null,
  role: null,
  userId: null,
  workspaceId: null,
}

const read = (eventsWaiting: boolean) =>
  resolveDesktopSessionWithMembershipAndEvents(
    answering([access({ eventsWaiting })]),
    LOOKUP,
    WORKSPACE,
    4
  )

describe('a desktop session read with its membership', () => {
  test('a member gets the session, the role and the scope', async () => {
    const { data, session: live } = await resolveDesktopSessionWithMembershipAndScope(
      answering([access()]),
      LOOKUP,
      WORKSPACE
    )
    expect(live).toMatchObject({ expiresAt: 9_000, sessionId: 'session', userId: ME })
    expect(data.membership).toMatchObject({ role: 'member', userId: ME, workspaceId: WORKSPACE })
    expect(data).not.toHaveProperty('eventsWaiting')
  })

  test('a live session without a membership, or whose workspace is gone, has no access', async () => {
    for (const row of [access(NO_MEMBERSHIP), access({ liveWorkspaceId: null })]) {
      const { data, session: live } = await resolveDesktopSessionWithMembershipAndScope(
        answering([row]),
        LOOKUP,
        WORKSPACE
      )
      expect(live?.userId).toBe(ME)
      expect(data.membership).toBeNull()
    }
  })

  test('a refused session gives nothing, and says nothing about waiting events', async () => {
    expect(
      await resolveDesktopSessionWithMembershipAndEvents(answering([]), LOOKUP, WORKSPACE, 4)
    ).toMatchObject({ data: { eventsWaiting: false, membership: null }, session: null })
  })

  test('an open stream learns of waiting events in the same read', async () => {
    expect((await read(true)).data).toMatchObject({
      eventsWaiting: true,
      membership: { role: 'member' },
    })
    expect((await read(false)).data.eventsWaiting).toBe(false)
  })
})

const roster = (rows: readonly unknown[]) =>
  resolveDesktopSessionWithRoster(answering(rows), LOOKUP, WORKSPACE)

const member = (userId: string, row: Record<string, unknown> = {}) => ({
  deletionRequestedAt: null,
  displayName: userId === ME ? 'Me' : 'Other',
  liveWorkspaceId: WORKSPACE,
  memberUserId: userId,
  role: userId === ME ? 'owner' : 'member',
  session,
  userId,
  ...row,
})

describe('a desktop session read with the workspace roster', () => {
  test('a member sees everyone, in the order they joined', async () => {
    const { data, session: live } = await roster([member(OTHER), member(ME)])
    expect(live?.userId).toBe(ME)
    expect(data.membership).toMatchObject({ role: 'owner', userId: ME })
    expect(data.members).toEqual([
      { displayName: 'Other', role: 'member', userId: OTHER },
      { displayName: 'Me', role: 'owner', userId: ME },
    ])
  })

  test('someone who is not a member sees no one, though the session is live', async () => {
    const outsider = member(ME, {
      liveWorkspaceId: null,
      memberUserId: null,
      role: null,
      userId: null,
    })
    for (const rows of [[outsider], [member(OTHER)]]) {
      const { data, session: live } = await roster(rows)
      expect(live?.userId).toBe(ME)
      expect(data).toEqual({ membership: null, members: [] })
    }
  })

  test('a refused session gives no roster', async () => {
    expect(await roster([])).toEqual({ data: { membership: null, members: [] }, session: null })
  })
})
