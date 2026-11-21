// Hermetic: skill digests computed from in-memory bytes.
import { describe, expect, test } from 'bun:test'

import {
  gitTreeDigest,
  isDigestExcluded,
  skillDigest,
} from '../shell/src/dev-runtime/skills/digest'

const file = (path: string, text: string, executable = false) => ({
  path,
  bytes: new TextEncoder().encode(text),
  executable,
})

describe('skill digests', () => {
  test('the folder digest ignores file order and CRLF line endings', () => {
    const a = skillDigest([file('SKILL.md', 'a\nb\n'), file('ref/x.md', 'x')])
    const b = skillDigest([file('ref/x.md', 'x'), file('SKILL.md', 'a\r\nb\r\n')])
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  test('any byte or name change changes the folder digest; excluded files do not', () => {
    const base = skillDigest([file('SKILL.md', 'a')])
    expect(skillDigest([file('SKILL.md', 'b')])).not.toBe(base)
    expect(skillDigest([file('skill.md', 'a')])).not.toBe(base)
    expect(skillDigest([file('SKILL.md', 'a'), file('metadata.json', '{}')])).toBe(base)
    expect(skillDigest([file('SKILL.md', 'a'), file('__pycache__/x.pyc', 'z')])).toBe(base)
    expect(isDigestExcluded('nested/metadata.json')).toBe(true)
    expect(isDigestExcluded('metadata.json/real.md')).toBe(false)
  })

  test('the git tree digest matches git for known trees', () => {
    // git's empty tree; real trees are compared with forge tree ids in the evidence record.
    expect(gitTreeDigest([])).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904')
    expect(gitTreeDigest([file('run.sh', 'x', true)])).not.toBe(
      gitTreeDigest([file('run.sh', 'x')])
    )
  })
})
