// A browser bundle that takes one helper from the shared barrel must not carry the constant
// tables of modules it never uses: the management catalog alone is about 10 KB minified.
import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('a barrel consumer drops the unused management catalog and constant tables', async () => {
  const entry = join(import.meta.dir, 'fixtures', 'barrel-accent-only.ts')
  const build = await Bun.build({ entrypoints: [entry], minify: true, target: 'browser' })
  expect(build.success).toBe(true)
  const code = await build.outputs[0]!.text()
  expect(code).not.toContain('softDeleteProject')
  expect(code).not.toContain('PI_HOST_PROFILE_NOT_PUBLISHED')
  expect(code).not.toContain('preambleMaxBytes')
  expect(code.length).toBeLessThan(1_024)
})
