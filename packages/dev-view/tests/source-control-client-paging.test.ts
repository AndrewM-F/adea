// Paged provider reads follow the cursor up to their page cap: timeline 10
// pages, sorted oldest first; changed files 30.
import { expect, test } from 'bun:test'

import { createScmClient } from '../src/source-control-app/client'

function endlessRuntime() {
  const calls: Array<{ operation: string; cursor?: string }> = []
  const runtime = {
    execute: async (command: { operation: string; body: { cursor?: string } }) => {
      calls.push({ operation: command.operation, cursor: command.body.cursor })
      const page = calls.length
      return {
        ok: true,
        value: {
          items: [
            { id: `item-${page}`, createdAt: `2026-11-${String(31 - page).padStart(2, '0')}` },
          ],
          nextCursor: `cursor-${page}`,
        },
      }
    },
  }
  return { calls, runtime }
}

const scope = { kind: 'local' } as never

test('the timeline reads at most 10 pages and sorts them oldest first', async () => {
  const { calls, runtime } = endlessRuntime()
  const items = await createScmClient(runtime as never, scope).timeline('gh:acme/widgets#7')
  expect(calls).toHaveLength(10)
  expect(calls[0]!.cursor).toBeUndefined()
  expect(calls[1]!.cursor).toBe('cursor-1')
  expect(calls[0]!.operation).toBe('dev.github.timeline')
  expect(items.map((item) => item.id)).toEqual(
    Array.from({ length: 10 }, (_, index) => `item-${10 - index}`)
  )
})

test('changed files read at most 30 pages', async () => {
  const { calls, runtime } = endlessRuntime()
  const files = await createScmClient(runtime as never, scope).files('gl:acme/widgets!7')
  expect(calls).toHaveLength(30)
  expect(calls[29]!.operation).toBe('dev.gitlab.files')
  expect(files).toHaveLength(30)
})
