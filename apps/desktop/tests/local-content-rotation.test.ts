import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// Do not invoke the old implementation: it deletes a device key. Inspect the
// registered handler before exercising the safe implementation with fixtures.
test('rotation is explicitly refused until recoverable migration exists', () => {
  const source = readFileSync(new URL('../shell/src/commands.ts', import.meta.url), 'utf8')
  expect(source).toMatch(
    /local_content_rotate_key: \(\) => \{\s*throw new Error\('local_content_rotation_unavailable'\)/u
  )
})

test('rotation refusal leaves a synthetic key and ciphertext unchanged', async () => {
  const source = readFileSync(new URL('../shell/src/commands.ts', import.meta.url), 'utf8')
  // Never invoke the old destructive handler, even against a fixture.
  expect(source).toMatch(
    /local_content_rotate_key: \(\) => \{\s*throw new Error\('local_content_rotation_unavailable'\)/u
  )
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createCommandSurface } = await import('../shell/src/commands')
  const dir = mkdtempSync(join(tmpdir(), 'adea-rotation-refusal-'))
  const invoke = createCommandSurface(dir)
  const key = join(dir, 'desktop-state', 'device.key')
  const ciphertext = join(dir, 'local-content', 'synthetic.sealed')
  writeFileSync(key, 'synthetic-key-canary')
  writeFileSync(ciphertext, 'synthetic-ciphertext-canary')
  expect(await invoke('local_content_rotate_key', { workspaceId: 'workspace-a' })).toEqual({
    ok: false,
    error: 'local_content_rotation_unavailable',
  })
  expect(readFileSync(key, 'utf8')).toBe('synthetic-key-canary')
  expect(readFileSync(ciphertext, 'utf8')).toBe('synthetic-ciphertext-canary')
})
