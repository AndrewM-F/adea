// Hermetic: the lock text ADEA writes matches upstream skills@1.9.0's format. No file system.
import { describe, expect, test } from 'bun:test'

import { lockTextWith } from '../shell/src/dev-runtime/skills/lock-writer'

const digest = 'a'.repeat(64)
const source = {
  source: 'owner/repo',
  sourceType: 'github' as const,
  sourceUrl: 'https://github.com/owner/repo.git',
  commit: 'b'.repeat(40),
  skillPath: 'skills/hello/SKILL.md',
}

describe('skills lock writer', () => {
  test('a new project lock is version 2, sorted, with a trailing newline', () => {
    const first = lockTextWith({
      kind: 'project',
      path: '/p/skills-lock.json',
      raw: undefined,
      name: 'zeta',
      entry: { source, digest },
      now: 't',
    })
    const text = lockTextWith({
      kind: 'project',
      path: '/p/skills-lock.json',
      raw: first,
      name: 'alpha',
      entry: { source, digest },
      now: 't',
    })
    expect(text.endsWith('}\n')).toBe(true)
    const lock = JSON.parse(text)
    expect(lock.version).toBe(2)
    expect(Object.keys(lock.skills)).toEqual(['alpha', 'zeta'])
    expect(lock.skills.alpha).toEqual({
      source: 'owner/repo',
      sourceUrl: 'https://github.com/owner/repo.git',
      commit: 'b'.repeat(40),
      sourceType: 'github',
      skillPath: 'skills/hello/SKILL.md',
      computedHash: digest,
    })
  })

  test('a local source is written relative to the project, as upstream does', () => {
    const lock = JSON.parse(
      lockTextWith({
        kind: 'project',
        path: '/p/skills-lock.json',
        raw: undefined,
        name: 'x',
        entry: { source: { source: '/p/vendor/x', sourceType: 'local' }, digest },
        now: 't',
      })
    )
    expect(lock.skills.x.source).toBe('./vendor/x')
  })

  test('the global lock keeps other keys and the first install time', () => {
    const raw = JSON.stringify({
      version: 3,
      skills: { hello: { installedAt: 'then', source: 'old', sourceType: 'github' } },
      dismissed: { prompt: true },
      lastSelectedAgents: ['codex'],
    })
    const lock = JSON.parse(
      lockTextWith({
        kind: 'global',
        path: '/h/.agents/.skill-lock.json',
        raw,
        name: 'hello',
        entry: { source, digest },
        now: 'now',
      })
    )
    expect(lock.dismissed).toEqual({ prompt: true })
    expect(lock.lastSelectedAgents).toEqual(['codex'])
    expect(lock.skills.hello).toMatchObject({
      skillFolderHash: digest,
      installedAt: 'then',
      updatedAt: 'now',
    })
  })

  test('removing an entry leaves the rest; an unreadable lock is refused, never rewritten', () => {
    const raw = lockTextWith({
      kind: 'project',
      path: '/p/skills-lock.json',
      raw: undefined,
      name: 'a',
      entry: { source, digest },
      now: 't',
    })
    expect(
      JSON.parse(
        lockTextWith({ kind: 'project', path: '/p/skills-lock.json', raw, name: 'a', now: 't' })
      ).skills
    ).toEqual({})
    for (const bad of ['{', '[]', '{"version":9,"skills":{}}', '{"version":2,"skills":{"a":1}}'])
      expect(() =>
        lockTextWith({ kind: 'project', path: '/p/l', raw: bad, name: 'a', now: 't' })
      ).toThrow()
    expect(() =>
      lockTextWith({
        kind: 'global',
        path: '/g',
        raw: '{"version":2,"skills":{}}',
        name: 'a',
        now: 't',
      })
    ).toThrow()
  })
})
