import { describe, expect, test } from 'bun:test'

import {
  GROUP_SHARE_MAX_WINDOW_MS,
  parseGroupRevokeRequest,
  parseGroupShareRequest,
  readCandidateSourceWorkspaceIds,
} from '../src/server/group-grant-requests'

const USER = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const user = { kind: 'user', userId: USER }
const agent = { agentId: AGENT, kind: 'agent' }

describe('parseGroupRevokeRequest', () => {
  test('names a member, optionally with one sharing scope', () => {
    expect(parseGroupRevokeRequest({ participant: user })).toEqual({
      participant: user,
      scope: null,
    })
    expect(parseGroupRevokeRequest({ participant: agent, scope: 'earlier_summary' })).toEqual({
      participant: agent,
      scope: 'earlier_summary',
    })
  })

  test('refuses grant tokens, extra keys and malformed members', () => {
    for (const body of [
      null,
      [],
      'x',
      {},
      { grantId: 'audience:x', kind: 'audience' },
      { participant: user, revision: 1 },
      { participant: { ...user, agentId: AGENT } },
      { participant: { kind: 'user', userId: 'nope' } },
      { participant: { kind: 'system' } },
      { participant: user, scope: 'all' },
      { participant: user, scope: null },
    ])
      expect(parseGroupRevokeRequest(body)).toBeNull()
  })
})

describe('parseGroupShareRequest', () => {
  test('requires an explicit window: null or 1 ms to one year', () => {
    expect(
      parseGroupShareRequest({ expiresInMs: null, participant: user, scope: 'earlier_history' })
    ).toEqual({ expiresInMs: null, participant: user, scope: 'earlier_history' })
    expect(
      parseGroupShareRequest({
        expiresInMs: GROUP_SHARE_MAX_WINDOW_MS,
        participant: agent,
        scope: 'earlier_summary',
      })?.expiresInMs
    ).toBe(GROUP_SHARE_MAX_WINDOW_MS)
    for (const expiresInMs of [
      undefined,
      0,
      -1,
      1.5,
      '60000',
      GROUP_SHARE_MAX_WINDOW_MS + 1,
      Infinity,
    ])
      expect(
        parseGroupShareRequest({ expiresInMs, participant: user, scope: 'earlier_history' })
      ).toBeNull()
  })

  test('refuses caller instants, revisions, grant ids and unknown scopes', () => {
    for (const extra of [
      { issuedAt: '2000-01-01T00:00:00.000Z' },
      { revision: 9 },
      { grantId: 'sharing:x' },
      { expiresAt: null },
    ])
      expect(
        parseGroupShareRequest({
          expiresInMs: null,
          participant: user,
          scope: 'earlier_history',
          ...extra,
        })
      ).toBeNull()
    expect(
      parseGroupShareRequest({ expiresInMs: null, participant: user, scope: 'history' })
    ).toBeNull()
    expect(parseGroupShareRequest({ expiresInMs: null, scope: 'earlier_history' })).toBeNull()
  })
})

const url = (query: string) => new URL(`http://localhost/x?${query}`)

describe('readCandidateSourceWorkspaceIds', () => {
  test('reads repeated sourceWorkspaceId parameters', () => {
    expect(
      readCandidateSourceWorkspaceIds(url(`sourceWorkspaceId=${USER}&sourceWorkspaceId=${AGENT}`))
    ).toEqual([USER, AGENT])
  })

  test('refuses none, too many, and unknown parameters rather than truncating', () => {
    expect(readCandidateSourceWorkspaceIds(url(''))).toBeNull()
    expect(readCandidateSourceWorkspaceIds(url(`sourceWorkspaceId=${USER}&limit=5`))).toBeNull()
    const many = Array.from({ length: 17 }, () => `sourceWorkspaceId=${USER}`).join('&')
    expect(readCandidateSourceWorkspaceIds(url(many))).toBeNull()
  })
})
