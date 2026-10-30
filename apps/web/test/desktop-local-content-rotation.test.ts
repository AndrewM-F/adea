import { expect, test } from 'bun:test'
import { localContentAuthority } from '../src/lib/desktop-local-content'

test('rotation refusal remains a rejected client operation', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const calls: unknown[] = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __adeaDesktop: {
        invoke: async (command: string, args: unknown) => {
          calls.push({ command, args })
          throw new Error('local_content_rotation_unavailable')
        },
      },
    },
  })
  try {
    await expect(localContentAuthority.rotateKey('workspace-a')).rejects.toThrow(
      'local_content_rotation_unavailable'
    )
    expect(calls).toEqual([
      { command: 'local_content_rotate_key', args: { workspaceId: 'workspace-a', batchSize: 100 } },
    ])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
