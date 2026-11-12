import { describe, expect, test } from 'bun:test'

import { toProjection } from '../src/lib/desktop-dev-runtime'
import { sessionNameFor } from '../src/lib/session-name'

describe('session names', () => {
  test('a session id always gets the same two-word name', () => {
    const id = '7c1d4f0e-2a6b-4c1e-9f3a-0b5d8e2c1a77'
    expect(sessionNameFor(id)).toBe(sessionNameFor(id))
    expect(sessionNameFor(id)).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
  })

  test('different ids spread over many names', () => {
    const names = new Set(
      Array.from({ length: 200 }, (_, index) => sessionNameFor(`session-${index}`))
    )
    expect(names.size).toBeGreaterThan(150)
  })

  test('the projection names a session with no display name instead of printing its id', () => {
    const projection = toProjection(
      { items: [{ id: 'p1', name: 'App' }] },
      {
        items: [
          { id: 'b6f0c1aa-1111-4222-8333-944455556666', projectId: 'p1', lifecycle: 'ready' },
          { id: 's2', projectId: 'p1', lifecycle: 'ready', displayName: 'Fix login' },
        ],
      }
    )
    const sessions = projection.projects[0]!.sessions
    expect(sessions[0]!.title).toBe(sessionNameFor('b6f0c1aa-1111-4222-8333-944455556666'))
    expect(sessions[0]!.title).not.toContain('b6f0c1aa')
    expect(sessions[1]!.title).toBe('Fix login')
  })
})
