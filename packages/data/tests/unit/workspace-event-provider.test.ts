import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('mounted workspace event subscriptions respect the local/hosted lifecycle', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--conditions=browser',
      '--conditions=development',
      'test',
      '--preload',
      '@adea-ai/ui/testing/solid-transform',
      fileURLToPath(new URL('../fixtures/workspace-event-provider.test.ts', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 10_000 }
  )
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
  expect(child.error).toBeUndefined()
  expect(child.signal).toBeNull()
  expect(child.status, output).toBe(0)
  expect(output).toContain('10 pass')
  expect(output).toContain('0 fail')
}, 12_000)

test('workspace navigation passes device-local ownership to the subscription gate', () => {
  const navigation = readFileSync(
    new URL('../../../../apps/web/src/components/workspace-navigation.tsx', import.meta.url),
    'utf8'
  )
  expect(navigation).toMatch(/useWorkspaceEventStream\(\{\s*enabled: \(\) => !props\.deviceLocal,/)
  const desktop = readFileSync(
    new URL('../../../../apps/web/src/components/desktop-workspace-entry.tsx', import.meta.url),
    'utf8'
  )
  expect(desktop).toContain('deviceLocal={workspaceState()?.deviceLocal === true}')
  expect(desktop).toContain('deviceLocal={props.deviceLocal}')
})
