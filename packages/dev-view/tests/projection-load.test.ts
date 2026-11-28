import { describe, expect, test } from 'bun:test'

import type { Scope } from '@adea-ai/types/dev-runtime'
import { createProjectionLoad } from '../src/projection-load'

const scope: Scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const other: Scope = { accountId: 'a', workspaceId: 'w2', runtimeNodeId: 'n' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createProjectionLoad', () => {
  test('a slow earlier load cannot overwrite a newer one', async () => {
    const applied: (string | undefined)[] = []
    const reads = [deferred<string>(), deferred<string>()]
    let call = 0
    const load = createProjectionLoad({
      read: () => reads[call++]!.promise,
      apply: (value) => applied.push(value),
    })
    const first = load(scope)
    const second = load(scope)
    reads[1]!.resolve('new')
    await second
    reads[0]!.resolve('old')
    await first
    expect(applied).toEqual(['new'])
  })

  test('a load a newer one superseded resolves only once the newer projection is applied', async () => {
    const applied: (string | undefined)[] = []
    const reads = [deferred<string>(), deferred<string>()]
    let call = 0
    const load = createProjectionLoad({
      read: () => reads[call++]!.promise,
      apply: (value) => applied.push(value),
    })
    let firstDone = false
    const first = load(scope).then(() => {
      firstDone = true
    })
    const second = load(scope)
    reads[0]!.resolve('old')
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Its caller reads what it changed next; the superseded answer is not that.
    expect(firstDone).toBe(false)
    reads[1]!.resolve('new')
    await Promise.all([first, second])
    expect(firstDone).toBe(true)
    expect(applied).toEqual(['new'])
  })

  test('a transient failure keeps the projection already shown for that scope', async () => {
    const applied: (string | undefined)[] = []
    let fail = false
    const load = createProjectionLoad({
      read: async () => {
        if (fail) throw new Error('bridge hiccup')
        return 'projection'
      },
      apply: (value) => applied.push(value),
    })
    await load(scope)
    fail = true
    await load(scope)
    expect(applied).toEqual(['projection'])
  })

  test('a failure for a different scope than the one shown clears it', async () => {
    const applied: (string | undefined)[] = []
    const load = createProjectionLoad({
      read: async (requested) => {
        if (requested === other) throw new Error('refused')
        return 'projection'
      },
      apply: (value) => applied.push(value),
    })
    await load(scope)
    await load(other)
    expect(applied).toEqual(['projection', undefined])
  })
})
