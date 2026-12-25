// dev.project.createNew: the project picker's New project (ported from T3 Code's
// createNamedProject). The host claims a named folder under the projects folder, starts a
// Git repository with a first commit, authorizes it, and binds it to the project id.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  createNewProjectFolder,
  newProjectFolderName,
  newProjectIconSvg,
} from '../shell/src/dev-runtime/projects/create-new'
import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import { GitChildKilledError, runGit } from '../shell/src/dev-runtime/worktrees/git-run'
import { decodeNewProjectResult } from '../../../packages/types/src/dev-runtime'
import type { DevCommand, DevOperation, Scope } from '../../../packages/types/src/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

// A git identity for the fixture repositories; the real host uses the owner's own.
const identity = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
}
const git = (args: readonly string[], options: { cwd: string; timeoutMs: number }) =>
  runGit(args, { ...options, env: identity })

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-create-new-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('new project folders (T3 Code port)', () => {
  test('a name becomes a safe folder name', () => {
    expect(newProjectFolderName('My Cool App!')).toBe('my-cool-app')
    expect(newProjectFolderName('Café Über')).toBe('cafe-uber')
    expect(newProjectFolderName('***')).toBe('project')
    expect(newProjectFolderName('con')).toBe('con-project')
    expect(newProjectIconSvg('My Cool App')).toContain('>MC</text>')
  })

  test('creates a Git repository with a README, an icon and a first commit', async () => {
    const projectsRoot = join(root, 'Projects')
    const folder = await createNewProjectFolder('My App', { projectsRoot, git })
    expect(folder.workspaceRoot).toBe(join(projectsRoot, 'my-app'))
    expect(folder.commitError).toBeUndefined()
    expect(readFileSync(join(folder.workspaceRoot, 'README.md'), 'utf8')).toContain('# My App')
    expect(existsSync(join(folder.workspaceRoot, 'assets', 'icon.svg'))).toBe(true)
    const log = await runGit(['log', '--format=%s'], { cwd: folder.workspaceRoot })
    expect(log.stdout.trim()).toBe('Initial commit')
  })

  test('a taken name moves on to the next free folder and never reuses one', async () => {
    const projectsRoot = join(root, 'Projects')
    mkdirSync(join(projectsRoot, 'my-app'), { recursive: true })
    const folder = await createNewProjectFolder('My App', { projectsRoot, git })
    expect(folder.workspaceRoot).toBe(join(projectsRoot, 'my-app-2'))
  })

  test('a failed git init removes the claimed folder', async () => {
    const projectsRoot = join(root, 'Projects')
    const failing = async () => ({ exitCode: 1, stdout: '', stderr: 'git is broken' })
    await expect(createNewProjectFolder('Broken', { projectsRoot, git: failing })).rejects.toThrow(
      'git is broken'
    )
    expect(existsSync(join(projectsRoot, 'broken'))).toBe(false)
  })

  test('a first commit that waits too long for a passphrase keeps the project', async () => {
    const folder = await createNewProjectFolder('Signed', {
      projectsRoot: join(root, 'Projects'),
      git: async (args, options) => {
        if (args.includes('commit'))
          throw new GitChildKilledError('remote_unavailable', 'git commit exceeded 30000ms', true)
        return git(args, options)
      },
    })
    expect(folder.commitError).toContain('too long')
    expect(existsSync(join(folder.workspaceRoot, 'README.md'))).toBe(true)
  })
})

describe('dev.project.createNew provider', () => {
  const command = (body: unknown): DevCommand =>
    ({
      schemaVersion: 1,
      operation: 'dev.project.createNew' as DevOperation,
      requestId: 'test-request',
      nonce: 'test-nonce',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      scope,
      capabilities: [],
      body,
    }) as DevCommand

  const boot = (options: { failImport?: boolean } = {}) => {
    const bookmarks = new Map<string, string>()
    const authorized: string[] = []
    const runtime = registerProjectSessionRuntime({
      authority: { registerCommandProvider() {} },
      dataDir: join(root, 'data'),
      scope,
      createNewProjectFolder: (name) =>
        createNewProjectFolder(name, { projectsRoot: join(root, 'Projects'), git }),
      authorizeRoot: (absolutePath) => {
        const id = randomUUID()
        bookmarks.set(id, absolutePath)
        authorized.push(absolutePath)
        return { id }
      },
      resolveImportRoot: (id) => {
        if (options.failImport) throw new Error('revoked')
        return { canonicalRoot: bookmarks.get(id)! }
      },
    })
    const handler = runtime.providers['dev.project.createNew' as DevOperation]!
    return { handler, authorized }
  }

  test('creates the repository, authorizes it and its projects folder, and binds it', async () => {
    mkdirSync(join(root, 'data'))
    const { handler, authorized } = boot()
    const projectId = randomUUID()
    const reply = decodeNewProjectResult(await handler(command({ projectId, name: 'Scratch' })))
    const workspaceRoot = join(root, 'Projects', 'scratch')
    expect(reply.workspaceRoot).toBe(workspaceRoot)
    expect(reply.project.id).toBe(projectId)
    expect(authorized).toEqual([join(root, 'Projects'), workspaceRoot])
  })

  test('a failed bind removes the new folder', async () => {
    mkdirSync(join(root, 'data'))
    const { handler } = boot({ failImport: true })
    await expect(
      Promise.resolve().then(() => handler(command({ projectId: randomUUID(), name: 'Gone' })))
    ).rejects.toThrow('revoked')
    expect(existsSync(join(root, 'Projects', 'gone'))).toBe(false)
  })
})
