// Browsing an approved folder on an SSH machine without a DOM: every read names the root id and a
// path relative to it, directories open and close, a change opens its diff, and a reply for a
// folder the person has since left is dropped.
import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import { childPath, createFolderController, parentPath } from '../src/locations/folder-controller'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

type World = { notGit: boolean; failing: Set<string>; slow?: Set<string> }

function fakeRuntime(world: World) {
  const commands: DevCommand[] = []
  const runtime: DevRuntimeService = {
    state: () => ({ status: 'ready' }) as ReturnType<DevRuntimeService['state']>,
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    execute: async (command): Promise<DevReply> => {
      commands.push(command)
      const target = (command.body as Record<string, unknown>).path
      if (typeof target === 'string' && world.slow?.has(target))
        await new Promise((resolve) => setTimeout(resolve, 30))
      const base = {
        schemaVersion: 1 as const,
        operation: command.operation,
        requestId: command.requestId,
      }
      const fail = (code: string, message: string) =>
        ({ ...base, ok: false, error: { code, retryable: false, message } }) as DevReply
      if (world.failing.has(command.operation)) return fail('remote_unavailable', 'machine is down')
      const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
      const body = command.body as Record<string, unknown>
      switch (command.operation) {
        case 'dev.machine.fileList':
          return ok({
            items:
              body.path === 'src'
                ? [{ name: 'main.ts', kind: 'file' }]
                : body.path === 'docs'
                  ? [{ name: 'guide.md', kind: 'file' }]
                  : [
                      { name: 'README.md', kind: 'file' },
                      { name: 'src', kind: 'directory' },
                      { name: 'link', kind: 'symlink' },
                      { name: 'docs', kind: 'directory' },
                    ],
          })
        case 'dev.machine.fileRead':
          return ok({ text: `contents of ${body.path}`, lines: 1 })
        case 'dev.machine.gitStatus':
          return world.notGit
            ? fail('not_git_repo', 'not a git repository')
            : ok({ branch: 'main', entries: [{ index: ' ', worktree: 'M', path: 'src/main.ts' }] })
        case 'dev.machine.gitDiff':
          return ok({ diff: `diff of ${body.file}`, truncated: body.staged === true })
        default:
          throw new Error(`unexpected operation ${command.operation}`)
      }
    },
  }
  return { runtime, commands }
}

async function withController(
  world: World,
  run: (
    controller: ReturnType<typeof createFolderController>,
    commands: DevCommand[],
    setRoot: (id: string) => void
  ) => Promise<void>
) {
  const { runtime, commands } = fakeRuntime(world)
  await createRoot(async (dispose) => {
    try {
      const [rootId, setRootId] = createSignal('root-1')
      const controller = createFolderController({ runtime, scope: () => SCOPE, rootId })
      await settle()
      await run(controller, commands, setRootId)
    } finally {
      dispose()
    }
  })
}

const world = (overrides: Partial<World> = {}): World => ({
  notGit: false,
  failing: new Set(),
  ...overrides,
})

describe('path helpers', () => {
  test('join and parent stay relative to the root', () => {
    expect(childPath('', 'a')).toBe('a')
    expect(childPath('a/b', 'c')).toBe('a/b/c')
    expect(parentPath('a/b')).toBe('a')
    expect(parentPath('a')).toBe('')
    expect(parentPath('')).toBe('')
  })
})

describe('an approved folder', () => {
  test('lists directories first and reads git status, all bound to the root id', async () => {
    await withController(world(), async (controller, commands) => {
      expect(controller.entries().map((entry) => entry.name)).toEqual([
        'docs',
        'src',
        'link',
        'README.md',
      ])
      expect(controller.git()).toMatchObject({ branch: 'main' })
      for (const command of commands) expect(command.body).toMatchObject({ rootId: 'root-1' })
    })
  })

  test('opens a directory, goes back up, and reads a file by its relative path', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.open('src', 'directory')
      expect(controller.directory()).toBe('src')
      expect(controller.entries().map((entry) => entry.name)).toEqual(['main.ts'])
      await controller.open('main.ts', 'file')
      expect(controller.preview()).toMatchObject({ title: 'src/main.ts', kind: 'file' })
      expect(controller.preview()?.text).toBe('contents of src/main.ts')
      const read = commands.find((command) => command.operation === 'dev.machine.fileRead')
      expect(read?.body).toEqual({ rootId: 'root-1', path: 'src/main.ts' })
      await controller.up()
      expect(controller.directory()).toBe('')
    })
  })

  test('a symlink is not followed or read', async () => {
    await withController(world(), async (controller, commands) => {
      const before = commands.length
      await controller.open('link', 'symlink')
      expect(commands.length).toBe(before)
      expect(controller.preview()).toBeUndefined()
    })
  })

  test('a change opens its diff for the file, staged or not, and says when it is cut short', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.showChange({ index: ' ', worktree: 'M', path: 'src/main.ts' })
      expect(controller.preview()).toMatchObject({ kind: 'change', text: 'diff of src/main.ts' })
      expect(controller.preview()?.note).toBeUndefined()
      await controller.showChange({ index: 'M', worktree: ' ', path: 'src/main.ts' })
      expect(controller.preview()?.note).toBe('The diff is cut short.')
      const diff = commands.findLast((command) => command.operation === 'dev.machine.gitDiff')
      expect(diff?.body).toEqual({ rootId: 'root-1', file: 'src/main.ts', staged: true })
    })
  })

  test('a folder that is not a git repository is a normal state', async () => {
    await withController(world({ notGit: true }), async (controller) => {
      expect(controller.git()).toBe('not_git')
      expect(controller.error()).toBeUndefined()
    })
  })

  test('a machine that is down shows its message and keeps nothing stale', async () => {
    await withController(
      world({ failing: new Set(['dev.machine.fileList']) }),
      async (controller) => {
        expect(controller.error()).toBe('machine is down')
        expect(controller.entries()).toEqual([])
      }
    )
  })

  test('switching folder resets the directory, the status and the preview', async () => {
    await withController(world(), async (controller, _commands, setRoot) => {
      await controller.open('src', 'directory')
      await controller.open('main.ts', 'file')
      expect(controller.preview()).toBeDefined()
      setRoot('root-2')
      await settle()
      expect(controller.directory()).toBe('')
      expect(controller.preview()).toBeUndefined()
      expect(controller.entries()).toHaveLength(4)
    })
  })

  test('of two quick moves, the folder or file opened last is the one shown', async () => {
    await withController(world({ slow: new Set(['docs', 'README.md']) }), async (controller) => {
      const toDocs = controller.open('docs', 'directory')
      const toSrc = controller.open('src', 'directory')
      await Promise.all([toDocs, toSrc])
      expect(controller.directory()).toBe('src')
      expect(controller.entries().map((entry) => entry.name)).toEqual(['main.ts'])
      expect(controller.loading()).toBe(false)
      await controller.up()
      const readme = controller.open('README.md', 'file')
      const change = controller.showChange({ index: ' ', worktree: 'M', path: 'src/main.ts' })
      await Promise.all([readme, change])
      expect(controller.preview()).toMatchObject({ kind: 'change', title: 'src/main.ts' })
    })
  })
})
