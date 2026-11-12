import { expect, test } from 'bun:test'
import { createShellRestarter } from '../scripts/live-restart.mjs'

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('a shell edit while Vite is still starting (no shell yet) is ignored, not a crash', async () => {
  const restarts: unknown[] = []
  const onChange = createShellRestarter({
    currentShell: () => undefined,
    restart: (shell) => restarts.push(shell),
    delayMs: 1,
  })
  expect(() => onChange('bun/index.ts')).not.toThrow()
  await settle()
  expect(restarts).toEqual([])
})

test('a shell edit restarts the running shell once, debounced', async () => {
  const shell = { exitCode: null } as never
  const restarts: unknown[] = []
  const onChange = createShellRestarter({
    currentShell: () => shell,
    restart: (running) => restarts.push(running),
    delayMs: 5,
  })
  onChange('bun/index.ts')
  onChange('client-dev-proxy.ts')
  onChange('client-dev-proxy.test.ts')
  await settle()
  expect(restarts).toEqual([shell])
})

test('an exited shell is not restarted by an edit', async () => {
  const restarts: unknown[] = []
  const onChange = createShellRestarter({
    currentShell: () => ({ exitCode: 0 }) as never,
    restart: (running) => restarts.push(running),
    delayMs: 1,
  })
  onChange('bun/index.ts')
  await settle()
  expect(restarts).toEqual([])
})
