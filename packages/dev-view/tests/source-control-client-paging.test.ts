// Paged provider reads follow the cursor up to their page cap: timeline 100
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
            { id: `item-${page}`, createdAt: new Date(1_800_000_000_000 - page).toISOString() },
          ],
          nextCursor: `cursor-${page}`,
        },
      }
    },
  }
  return { calls, runtime }
}

const scope = { kind: 'local' } as never

test('the timeline reads at most 100 pages and sorts them oldest first', async () => {
  const { calls, runtime } = endlessRuntime()
  const items = await createScmClient(runtime as never, scope).timeline('gh:acme/widgets#7')
  expect(calls).toHaveLength(100)
  expect(calls[0]!.cursor).toBeUndefined()
  expect(calls[1]!.cursor).toBe('cursor-1')
  expect(calls[0]!.operation).toBe('dev.github.timeline')
  expect(items.map((item) => item.id)).toEqual(
    Array.from({ length: 100 }, (_, index) => `item-${100 - index}`)
  )
})

test('changed files read at most 30 pages', async () => {
  const { calls, runtime } = endlessRuntime()
  const files = await createScmClient(runtime as never, scope).files('gl:acme/widgets!7')
  expect(calls).toHaveLength(30)
  expect(calls[29]!.operation).toBe('dev.gitlab.files')
  expect(files).toHaveLength(30)
})

test('checks follow the cursor past the first hundred', async () => {
  // Regression: only the first page was read, so a failing job on the second never showed.
  const { calls, runtime } = endlessRuntime()
  const checks = await createScmClient(runtime as never, scope).checks('gh:acme/widgets#7', 'a')
  expect(calls[1]).toEqual({ operation: 'dev.github.checks', cursor: 'cursor-1' })
  expect(checks[1]!.id).toBe('item-2')
})

test('commits past the first hundred are read, oldest first on both providers', async () => {
  // Regression: only the first page was read, so a long pull request had no head commit in its
  // Commits and Checks lists. GitLab pages from the newest commit, GitHub from the oldest.
  const github = endlessRuntime()
  const commits = await createScmClient(github.runtime as never, scope).commits('gh:acme/widgets#7')
  expect(github.calls[1]).toEqual({ operation: 'dev.github.commits', cursor: 'cursor-1' })
  expect((commits as unknown as { id: string }[]).slice(0, 2).map((item) => item.id)).toEqual([
    'item-1',
    'item-2',
  ])
  const gitlab = endlessRuntime()
  const reversed = await createScmClient(gitlab.runtime as never, scope).commits(
    'gl:acme/widgets!7'
  )
  expect((reversed as unknown as { id: string }[]).slice(-2).map((item) => item.id)).toEqual([
    'item-2',
    'item-1',
  ])
})

test('labels follow the cursor past the first hundred', async () => {
  // Regression: a repository's labels after the hundredth could not be picked.
  const { calls, runtime } = endlessRuntime()
  await createScmClient(runtime as never, scope).labels('repo-1')
  expect(calls[1]!.cursor).toBe('cursor-1')
})

test('project inventory follows a bounded continuation beyond 500 items', async () => {
  const projects = Array.from({ length: 501 }, (_, i) => ({ id: 'project-' + i }))
  const calls: Array<{ cursor?: string; limit?: number }> = []
  const runtime = {
    execute: async (command: { operation: string; body: { cursor?: string; limit?: number } }) => {
      expect(command.operation).toBe('dev.project.list')
      calls.push(command.body)
      return {
        ok: true,
        value: command.body.cursor
          ? { items: projects.slice(500) }
          : { items: projects.slice(0, 500), nextCursor: projects[499]!.id },
      }
    },
  }
  expect(await createScmClient(runtime as never, scope).projects()).toEqual(projects as never)
  expect(calls).toEqual([{ limit: 500 }, { limit: 500, cursor: 'project-499' }])
})
