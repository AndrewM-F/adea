// Hermetic unit tests of the `.adea/actions.json` grammar and its resolution (adea#396): pure
// functions only, no files, no processes.
import { describe, expect, test } from 'bun:test'

import {
  actionDigest,
  argvProblem,
  parseProjectActionsManifest,
  relativePathProblem,
  type ProjectActionsManifest,
} from '../shell/src/dev-runtime/project-actions/manifest'
import {
  resolveProjectActions,
  worktreeSetupWorkflow,
} from '../shell/src/dev-runtime/project-actions/host'
import { workflowDigest } from '../shell/src/dev-runtime/worktrees/bootstrap'

const valid = {
  version: 1,
  actions: [
    {
      id: 'install',
      label: 'Install dependencies',
      kind: 'setup',
      argv: ['bun', 'install', '--frozen-lockfile'],
    },
    { id: 'dev', label: 'Start the dev server', kind: 'dev', argv: ['bun', 'run', 'dev'] },
    {
      id: 'test-web',
      label: 'Web tests',
      kind: 'test',
      argv: ['bun', 'test'],
      cwd: 'apps/web',
      env: ['CI'],
      timeoutSeconds: 600,
    },
    { id: 'clean', label: 'Clean', kind: 'cleanup', argv: ['./scripts/clean'] },
  ],
  defaults: { dev: 'dev', test: 'test-web' },
  worktree: { setup: ['install'] },
}

function parse(value: unknown) {
  return parseProjectActionsManifest(JSON.stringify(value))
}

function problemsOf(value: unknown) {
  const result = parse(value)
  if (result.ok) throw new Error('expected problems')
  return result.problems
}

function withAction(action: Record<string, unknown>) {
  return { version: 1, actions: [{ id: 'a', label: 'A', kind: 'build', ...action }] }
}

describe('project actions manifest', () => {
  test('parses a valid manifest and its defaults and worktree setup', () => {
    const result = parse(valid)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.manifest.actions.map((action) => action.id)).toEqual([
      'install',
      'dev',
      'test-web',
      'clean',
    ])
    expect(result.manifest.actions[2]).toEqual({
      id: 'test-web',
      label: 'Web tests',
      kind: 'test',
      argv: ['bun', 'test'],
      cwd: 'apps/web',
      envKeys: ['CI'],
      timeoutSeconds: 600,
    })
    expect(result.manifest.defaults).toEqual({ dev: 'dev', test: 'test-web' })
    expect(result.manifest.worktreeSetup).toEqual(['install'])
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/)
  })

  test('the digest ignores formatting and key order but not content', () => {
    const first = parse(valid)
    const reordered = parseProjectActionsManifest(
      JSON.stringify({ worktree: valid.worktree, defaults: valid.defaults, ...valid }, null, 4)
    )
    expect(first.ok && reordered.ok && first.digest === reordered.digest).toBe(true)
    const changed = parse({
      ...valid,
      actions: [{ ...valid.actions[0], argv: ['bun', 'install'] }, ...valid.actions.slice(1)],
    })
    expect(first.ok && changed.ok && first.digest !== changed.digest).toBe(true)
  })

  test('an action digest moves with every field that decides what runs', () => {
    const base = {
      id: 'a',
      label: 'A',
      kind: 'build' as const,
      argv: ['make'],
      cwd: '',
      envKeys: [] as string[],
    }
    const digest = actionDigest(base)
    for (const change of [
      { argv: ['make', 'all'] },
      { cwd: 'src' },
      { envKeys: ['HOME2'] },
      { timeoutSeconds: 5 },
      { kind: 'test' as const },
      { label: 'B' },
    ])
      expect(actionDigest({ ...base, ...change })).not.toBe(digest)
  })

  test('refuses shell and interpreter command text', () => {
    for (const argv of [
      ['sh', '-c', 'rm -rf /'],
      ['bash', '-ec', 'echo hi'],
      ['/bin/zsh', '-lc', 'echo hi'],
      ['C:\\Windows\\System32\\cmd.exe', '/c', 'dir'],
      ['pwsh', '-Command', 'Get-ChildItem'],
      ['powershell.exe', '-EncodedCommand', 'ZQBjAGgAbwA='],
      ['node', '-e', 'process.exit(1)'],
      ['bun', '--eval', '1'],
      ['python3', '-c', 'print(1)'],
      ['ruby', '-e', 'puts 1'],
      ['perl', '-ne', 'print'],
      ['env', '-S', 'sh -c x'],
      ['bash', '-s'],
    ])
      expect(argvProblem(argv)).toContain('command text')
    expect(argvProblem(['bash', 'scripts/setup.sh'])).toBeUndefined()
    expect(argvProblem(['python3', '-m', 'pytest'])).toBeUndefined()
    expect(argvProblem(['node', 'scripts/build.mjs', '--check'])).toBeUndefined()
  })

  test('refuses program paths that leave the checkout or are machine specific', () => {
    expect(argvProblem(['../outside/tool'])).toContain('inside the checkout')
    expect(argvProblem(['./scripts/../../x'])).toContain('inside the checkout')
    expect(argvProblem(['/usr/local/bin/tool'])).toContain('relative to the checkout')
    expect(argvProblem(['C:\\tools\\x.exe'])).toContain('backslash')
    expect(argvProblem(['./scripts/dev'])).toBeUndefined()
    expect(argvProblem(['scripts/dev'])).toBeUndefined()
  })

  test('refuses secret values in arguments', () => {
    const fake = ['gh', 'p_', 'a'.repeat(36)].join('')
    expect(argvProblem(['curl', '-H', `Authorization: token ${fake}`])).toContain('secret')
    expect(argvProblem(['tool', ['--token=', 'abc123'].join('')])).toContain('secret')
    expect(argvProblem(['tool', ['API_KEY=', 'abc'].join('')])).toContain('secret')
    expect(
      argvProblem(['git', 'clone', ['https://user:', 'hunter2@example.com/x.git'].join('')])
    ).toContain('secret')
    expect(argvProblem(['tool', '--token-file', '.token'])).toBeUndefined()
  })

  test('refuses environment values, bad names and duplicates', () => {
    expect(problemsOf(withAction({ argv: ['make'], env: { TOKEN: 'x' } }))[0]!.message).toContain(
      'names only'
    )
    expect(problemsOf(withAction({ argv: ['make'], env: ['TOKEN=x'] }))[0]!.message).toContain(
      'never NAME=value'
    )
    expect(problemsOf(withAction({ argv: ['make'], env: ['1BAD'] }))[0]!.path).toBe(
      'actions[0].env[0]'
    )
    expect(problemsOf(withAction({ argv: ['make'], env: ['A', 'A'] }))[0]!.message).toContain(
      'twice'
    )
  })

  test('refuses traversal and absolute folders', () => {
    for (const cwd of ['../x', 'a/../../b', '/etc', 'C:/x', '~/x', 'a\\b', 'a//b'])
      expect(problemsOf(withAction({ argv: ['make'], cwd }))[0]!.path).toBe('actions[0].cwd')
    expect(relativePathProblem('packages/web')).toBeUndefined()
    expect(relativePathProblem('packages/web/')).toBeUndefined()
  })

  test('refuses unknown keys, versions, kinds, ids and limits', () => {
    expect(problemsOf({ ...valid, hooks: {} })[0]).toEqual({
      path: 'hooks',
      message: 'unknown key',
    })
    expect(problemsOf({ ...valid, version: 2 })[0]!.path).toBe('version')
    expect(problemsOf(withAction({ argv: ['make'], kind: 'deploy' }))[0]!.path).toBe(
      'actions[0].kind'
    )
    expect(problemsOf(withAction({ argv: ['make'], id: 'Bad Id' }))[0]!.path).toBe('actions[0].id')
    expect(problemsOf(withAction({ argv: ['make'], shell: 'make' }))[0]!.path).toBe(
      'actions[0].shell'
    )
    expect(problemsOf(withAction({ argv: ['make'], timeoutSeconds: 7200 }))[0]!.path).toBe(
      'actions[0].timeoutSeconds'
    )
    expect(
      parse({
        version: 1,
        actions: [{ id: 'd', label: 'D', kind: 'dev', argv: ['x'], timeoutSeconds: 7200 }],
      }).ok
    ).toBe(true)
    const many = Array.from({ length: 33 }, (_, index) => ({
      id: `a${index}`,
      label: 'A',
      kind: 'build',
      argv: ['make'],
    }))
    expect(problemsOf({ version: 1, actions: many })[0]!.path).toBe('actions')
    expect(problemsOf('{').length).toBe(1)
    expect(parseProjectActionsManifest('{').ok).toBe(false)
    expect(parseProjectActionsManifest(' '.repeat(65 * 1024)).ok).toBe(false)
  })

  test('defaults and the worktree setup must name actions of the right kind', () => {
    expect(problemsOf({ ...valid, defaults: { dev: 'install' } })[0]!.message).toContain(
      'setup action'
    )
    expect(problemsOf({ ...valid, defaults: { build: 'nope' } })[0]!.path).toBe('defaults.build')
    expect(problemsOf({ ...valid, worktree: { setup: ['dev'] } })[0]!.message).toContain(
      'setup action'
    )
    expect(problemsOf({ ...valid, worktree: { setup: ['install', 'install'] } })[0]!.message).toBe(
      'repeats an action'
    )
    expect(problemsOf({ ...valid, worktree: { teardown: ['clean'] } })[0]!.path).toBe(
      'worktree.teardown'
    )
  })
})

describe('project actions resolution', () => {
  const manifest = (() => {
    const result = parse(valid)
    if (!result.ok) throw new Error('fixture')
    return result.manifest
  })() satisfies ProjectActionsManifest

  test('approval states, defaults and the worktree setup follow approvals and overrides', () => {
    const approved = new Set<string>()
    const resolve = (overrides = {}) =>
      resolveProjectActions({
        manifest,
        overrides: {
          defaultActionIds: [],
          disabledActionIds: [],
          worktreeSetup: 'repository',
          ...overrides,
        },
        approval: (subject, id, digest) =>
          approved.has(`${subject}:${id}:${digest}`)
            ? 'approved'
            : approved.has(`${subject}:${id}:old`)
              ? 'changed'
              : 'required',
      })
    let resolved = resolve()
    expect(resolved.actions.map((action) => action.approval)).toEqual([
      'required',
      'required',
      'required',
      'required',
    ])
    expect(
      resolved.actions.filter((action) => action.isDefault).map((action) => action.id)
    ).toEqual(['dev', 'test-web'])
    expect(resolved.worktreeSetup).toMatchObject({
      actionIds: ['install'],
      approval: 'required',
      enabled: false,
    })
    const workflow = worktreeSetupWorkflow(manifest)!
    expect(resolved.worktreeSetup!.digest).toBe(workflowDigest(workflow))
    expect(workflow.steps[0]).toEqual({
      id: 'install',
      argv: ['bun', 'install', '--frozen-lockfile'],
      timeoutMs: 900_000,
    })

    approved.add(`worktree_setup:worktree_setup:${workflowDigest(workflow)}`)
    approved.add(`action:dev:${actionDigest(manifest.actions[1]!)}`)
    approved.add('action:clean:old')
    resolved = resolve()
    expect(resolved.worktreeSetup!.enabled).toBe(true)
    expect(resolved.actions.find((action) => action.id === 'dev')!.approval).toBe('approved')
    expect(resolved.actions.find((action) => action.id === 'clean')!.approval).toBe('changed')

    // This machine's overrides narrow, never add: the setup can be turned off, an action turned
    // off (which also stops the setup that uses it), and another default chosen per kind.
    expect(resolve({ worktreeSetup: 'off' }).worktreeSetup!.enabled).toBe(false)
    const narrowed = resolve({ disabledActionIds: ['install'], defaultActionIds: ['missing'] })
    expect(narrowed.worktreeSetup!.enabled).toBe(false)
    expect(narrowed.actions.find((action) => action.id === 'install')!.disabled).toBe(true)
    expect(narrowed.actions.find((action) => action.id === 'dev')!.isDefault).toBe(true)
  })
})
