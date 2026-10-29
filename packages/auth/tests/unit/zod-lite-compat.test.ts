import { describe, expect, test } from 'bun:test'
import { zodCompatibilityProblems } from './zod-lite-compat'

const valid = `import z from 'zod';
const schema = z.object({ token: z.string(), expires_at: z.number() });
const result = schema.safeParse(value);
if (result.success) consume(result.data);`

describe('zod lite compatibility', () => {
  test('accepts the supported adapter shape', () => {
    expect(zodCompatibilityProblems(valid)).toEqual([])
    expect(zodCompatibilityProblems(valid + '\nimport(`other`)')).toEqual([])
  })
  test('rejects unsupported imports, uses, shadowing and schema changes', () => {
    for (const source of [
      valid.replace("import z from 'zod'", "import { z } from 'zod'"),
      valid + "\nimport('zod')",
      valid + '\nfunction other(z) { return z.string() }',
      valid + '\nfunction other({ z }) { return z.string() }',
      valid + '\nconst other = z["string"]()',
      valid + '\nconst name = "zod"',
      valid + '\nconst name = `zod`',
      valid.replace('expires_at: z.number()', 'expires_at: z.number().optional()'),
      valid.replace('result.data', 'result.error'),
      valid.replace('schema.safeParse(value)', 'schema.parse(value)'),
      valid + "\nexport { x } from 'zod'",
    ])
      expect(zodCompatibilityProblems(source).length).toBeGreaterThan(0)
  })
})
