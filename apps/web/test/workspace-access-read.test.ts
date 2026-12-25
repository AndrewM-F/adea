// The membership read with a principal serves that principal's first permission check and nothing else.
import { describe, expect, test } from 'bun:test'

import {
  ACCESS_READ_MAX_AGE_MS,
  holdWorkspaceAccess,
  requestWorkspaceId,
  takeWorkspaceAccess,
} from '../src/server/workspace-access-read'

const A = '00000000-0000-4000-8000-0000000000aa'
const B = '00000000-0000-4000-8000-0000000000bb'
const person = () => ({ kind: 'user' as const, userId: 'user-1' })
const of = (path: string) => requestWorkspaceId(new Request(`https://octy.ink${path}`))
const read = { membership: null, scope: null }

describe('the access read with a principal', () => {
  test('is taken once', () => {
    const principal = person()
    holdWorkspaceAccess(principal, A, read)
    expect(takeWorkspaceAccess(principal, A)).toBe(read)
    expect(takeWorkspaceAccess(principal, A)).toBeUndefined()
  })

  test('belongs to one principal object and one workspace', () => {
    const principal = person()
    holdWorkspaceAccess(principal, A, read)
    // The same person in another request is another object.
    expect(takeWorkspaceAccess(person(), A)).toBeUndefined()
    expect(takeWorkspaceAccess(principal, B)).toBeUndefined()
  })

  test('is not used once the route has waited', () => {
    const principal = person()
    holdWorkspaceAccess(principal, A, read, 1_000)
    expect(takeWorkspaceAccess(principal, A, 1_000 + ACCESS_READ_MAX_AGE_MS + 1)).toBeUndefined()
    holdWorkspaceAccess(principal, A, read, 1_000)
    // A clock that went backwards says nothing about the age.
    expect(takeWorkspaceAccess(principal, A, 999)).toBeUndefined()
  })

  test('names the workspace only from a well-formed workspace path', () => {
    expect(of(`/api/v1/workspaces/${A}/projects?x=1`)).toBe(A)
    expect(of(`/api/workspaces/${A}`)).toBe(A)
    for (const path of [
      '/api/workspaces',
      '/api/workspaces/reorder',
      '/api/v1/account/summary',
      `/api/v1/workspaces/${A}x/projects`,
      `/api/v1/account/${A}`,
      `/other/api/v1/workspaces/${A}/projects`,
    ])
      expect(of(path)).toBeUndefined()
  })
})
