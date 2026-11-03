import { describe, expect, test } from 'bun:test'

import { toProjection } from '../src/lib/desktop-dev-runtime'

const project = (repos: unknown) => ({
  items: [{ id: '5c05599e-0000-4000-8000-000000000001', repoIds: ['r1'], repos, version: 1 }],
})

describe('local project names', () => {
  test('a project bound to a repository carries its directory name', () => {
    const projection = toProjection(
      project([
        { repoId: 'r1', rootBookmarkId: 'b1', canonicalRoot: '/Users/me/Developer/e2e-repo' },
      ]),
      { items: [] }
    )
    expect(projection.projects[0]?.localName).toBe('e2e-repo')
  })

  test('handles a trailing slash and a Windows path', () => {
    expect(
      toProjection(project([{ repoId: 'r1', canonicalRoot: '/srv/code/app/' }]), { items: [] })
        .projects[0]?.localName
    ).toBe('app')
    expect(
      toProjection(project([{ repoId: 'r1', canonicalRoot: 'C:\\code\\win-app' }]), { items: [] })
        .projects[0]?.localName
    ).toBe('win-app')
  })

  test('has no local name when the runtime reports no repository', () => {
    expect(toProjection(project(undefined), { items: [] }).projects[0]?.localName).toBeUndefined()
    expect(toProjection(project([]), { items: [] }).projects[0]?.localName).toBeUndefined()
  })
})
