import { MachineNotConnectedError } from '@adea-ai/api-client'
import { describe, expect, test } from 'bun:test'

import { createRemoteNames, NamesNeedApprovalError } from '../src/lib/remote-names'

const workspace = { id: 'w' }

function world(access: 'connected' | 'needs_approval' | 'no_machine') {
  let clock = 0
  let key = false
  let connects = 0
  const names = createRemoteNames(
    async () => {
      connects += 1
      key = access === 'connected'
      return access
    },
    () => clock
  )
  return {
    names,
    connects: () => connects,
    after: (ms: number) => (clock += ms),
    read: async () => [
      key ? { title: 'Ship it' } : { title: 'Private task', unopened: true as const },
    ],
    write: async () => {
      if (!key) throw new MachineNotConnectedError()
      return 'written'
    },
  }
}

describe('sealed names on a page that connected to no workspace', () => {
  test('a list is read again with the key once the browser is connected', async () => {
    const w = world('connected')
    expect(await w.names.opened(workspace, w.read)).toEqual([{ title: 'Ship it' }])
    expect(await w.names.opened(workspace, w.read)).toEqual([{ title: 'Ship it' }])
    expect(w.connects()).toBe(1)
  })

  test('a browser nobody approved keeps the placeholders, and asks only now and then', async () => {
    const w = world('needs_approval')
    const shown = [{ title: 'Private task', unopened: true }]
    expect(await w.names.opened(workspace, w.read)).toEqual(shown as never)
    await w.names.opened(workspace, w.read)
    expect(w.connects()).toBe(1)
    w.after(2 * 60_000)
    await w.names.opened(workspace, w.read)
    expect(w.connects()).toBe(2)
  })

  test('a write connects first, or says that the browser needs approval', async () => {
    const w = world('connected')
    expect(await w.names.named(workspace, w.write)).toBe('written')
    const refused = world('needs_approval')
    await expect(refused.names.named(workspace, refused.write)).rejects.toBeInstanceOf(
      NamesNeedApprovalError
    )
    const other = new Error('offline')
    await expect(
      w.names.named(workspace, async () => {
        throw other
      })
    ).rejects.toBe(other)
  })
})
