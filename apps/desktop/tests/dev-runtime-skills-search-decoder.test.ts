// Hermetic: the skills.sh reply decoder, label sanitizer and query rules, on in-memory input only.
import { describe, expect, test } from 'bun:test'

import {
  createSkillsShSearch,
  decodeSkillsShResponse,
  normalizeQuery,
  retryAfterMs,
  safeSkillUrl,
  sanitizeLabel,
} from '../shell/src/dev-runtime/skills/search'

// Written as code points so no invisible character sits in the source.
const NUL = String.fromCharCode(0)
const ZWSP = String.fromCharCode(0x200b)
const RLO = String.fromCharCode(0x202e)

describe('skill search reply', () => {
  test('keeps well-formed hits and builds their URL on skills.sh', () => {
    const hits = decodeSkillsShResponse(
      {
        skills: [
          { source: 'vercel-labs/agent-skills', skillId: 'react', name: 'react', installs: 12 },
          { source: 'open.feishu.cn', skillId: 'lark-event', name: 'lark-event' },
        ],
      },
      20
    )
    expect(hits).toEqual([
      {
        id: 'vercel-labs/agent-skills/react',
        name: 'react',
        source: 'vercel-labs/agent-skills',
        sourceKind: 'github',
        installs: 12,
        url: 'https://skills.sh/vercel-labs/agent-skills/react',
      },
      {
        id: 'open.feishu.cn/lark-event',
        name: 'lark-event',
        source: 'open.feishu.cn',
        sourceKind: 'well-known',
        url: 'https://skills.sh/open.feishu.cn/lark-event',
      },
    ])
  })

  test('drops hits whose source or id could carry a path, scheme or markup', () => {
    const hits = decodeSkillsShResponse(
      {
        skills: [
          { source: '../../etc', skillId: 'x', name: 'x' },
          { source: 'javascript:alert(1)', skillId: 'x', name: 'x' },
          { source: 'a/b', skillId: '<script>', name: 'x' },
          { source: 'a/b', skillId: 'ok', name: `<img src=x onerror=alert(1)>${RLO}gnp.exe` },
          { source: 'a/b', skillId: 'ok', name: 'dupe' },
          { source: 'a/b', skillId: 'neg', name: 'n', installs: -1 },
        ],
      },
      20
    )
    expect(hits.map((hit) => hit.id)).toEqual(['a/b/ok', 'a/b/neg'])
    expect(hits[0]!.name).toBe('img src=x onerror=alert(1) gnp.exe')
    expect(hits[1]!.installs).toBeUndefined()
  })

  test('rejects a reply that is not the expected shape and honours the limit', () => {
    expect(() => decodeSkillsShResponse('<html>', 20)).toThrow('unexpected')
    expect(() => decodeSkillsShResponse({ skills: 'x' }, 20)).toThrow('unexpected')
    const many = {
      skills: Array.from({ length: 50 }, (_, i) => ({
        source: 'a/b',
        skillId: `s${i}`,
        name: `s${i}`,
      })),
    }
    expect(decodeSkillsShResponse(many, 20)).toHaveLength(20)
  })

  test('labels lose control, bidi and zero-width characters and stay bounded', () => {
    expect(sanitizeLabel(`a${NUL}b${ZWSP}c${RLO}d`, 64)).toBe('a b c d')
    expect(sanitizeLabel('x'.repeat(300), 128)).toHaveLength(128)
    expect(sanitizeLabel('   ', 10)).toBeUndefined()
    expect(sanitizeLabel(42, 10)).toBeUndefined()
  })

  test('only https URLs on allowlisted hosts pass', () => {
    expect(safeSkillUrl('https://github.com/a/b')?.hostname).toBe('github.com')
    expect(safeSkillUrl('http://github.com/a/b')).toBeUndefined()
    expect(safeSkillUrl('https://evil.example/a')).toBeUndefined()
    expect(safeSkillUrl('https://user:pw@github.com/a')).toBeUndefined()
    expect(safeSkillUrl('javascript:alert(1)')).toBeUndefined()
  })

  test('queries are trimmed text of 2 to 64 characters', () => {
    expect(normalizeQuery('  react  hooks ')).toBe('react hooks')
    expect(normalizeQuery('a')).toBeUndefined()
    expect(normalizeQuery(`${RLO}${NUL}${ZWSP}`)).toBeUndefined()
    expect(normalizeQuery('q'.repeat(100))).toHaveLength(64)
  })

  test('a query with nothing searchable left finds nothing, sends nothing and is not an error', async () => {
    let sent = 0
    const search = createSkillsShSearch({
      fetch: (async () => {
        sent++
        return new Response('{}')
      }) as unknown as typeof fetch,
    })
    expect(await search.search(`${RLO}${NUL}x`)).toEqual({ results: [], cached: false })
    expect(sent).toBe(0)
  })

  test('Retry-After reads seconds and HTTP dates', () => {
    expect(retryAfterMs('7', 0)).toBe(7000)
    expect(retryAfterMs(new Date(5000).toUTCString(), 1000)).toBe(4000)
    expect(retryAfterMs('soon', 0)).toBeUndefined()
    expect(retryAfterMs(null, 0)).toBeUndefined()
  })
})
