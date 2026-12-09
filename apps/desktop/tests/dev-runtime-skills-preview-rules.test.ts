// Hermetic: which preview sources are accepted, how Git sources are read and fetched (with a fake
// git), how licenses and scripts are read, how errors are redacted, and the telemetry-off upstream
// wrapper. In-memory input only, apart from empty staging folders that are removed again.
import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'

import { SkillError, redactSecrets, toChannelError } from '../shell/src/dev-runtime/skills/errors'
import {
  SUBMODULES_NOT_FETCHED,
  classifyPreviewSource,
  createSkillPreviewService,
  detectLicense,
  fetchGitSource,
  gitEnv,
  gitFailure,
  hasScripts,
  parseGitSource,
} from '../shell/src/dev-runtime/skills/preview'
import { type SkillsUpstream, wrapSkillsModule } from '../shell/src/dev-runtime/skills/upstream'

const file = (path: string, text: string, executable = false) => ({
  path,
  bytes: new TextEncoder().encode(text),
  executable,
})

describe('skill preview rules', () => {
  test('accepts https GitHub or GitLab URLs, owner/repo and absolute paths only', () => {
    expect(classifyPreviewSource('https://github.com/a/b')).toBe('git-url')
    expect(classifyPreviewSource('https://gitlab.com/g/s/p')).toBe('git-url')
    expect(classifyPreviewSource('a/b/skills/x')).toBe('shorthand')
    expect(classifyPreviewSource('/abs/path')).toBe('local')
    for (const bad of [
      'http://github.com/a/b',
      'git@github.com:a/b.git',
      'ssh://github.com/a/b',
      'file:///etc',
      'ext::sh -c id',
      'https://evil.example/a/b',
      'https://user:pw@github.com/a/b',
      'https://skills.sh/a/b',
      'https://github.com/a/b?x=1',
      '/abs/../etc',
      'a/../b',
      ' a/b',
      'a b/c',
    ])
      expect(() => classifyPreviewSource(bad)).toThrow(SkillError)
  })

  test('reads repository, ref and folder from a Git source the way upstream does', () => {
    expect(parseGitSource('a/b', 'shorthand')).toEqual({
      type: 'github',
      url: 'https://github.com/a/b.git',
    })
    expect(parseGitSource('a/b/skills/x', 'shorthand')).toEqual({
      type: 'github',
      url: 'https://github.com/a/b.git',
      subpath: 'skills/x',
    })
    expect(parseGitSource('https://github.com/a/b.git', 'git-url')).toEqual({
      type: 'github',
      url: 'https://github.com/a/b.git',
    })
    expect(parseGitSource('https://github.com/a/b/tree/v1/skills/x', 'git-url')).toEqual({
      type: 'github',
      url: 'https://github.com/a/b.git',
      ref: 'v1',
      subpath: 'skills/x',
    })
    expect(parseGitSource('https://gitlab.com/g/s/p', 'git-url')).toEqual({
      type: 'gitlab',
      url: 'https://gitlab.com/g/s/p.git',
    })
    expect(parseGitSource('https://gitlab.com/g/p/-/tree/main/skills', 'git-url')).toEqual({
      type: 'gitlab',
      url: 'https://gitlab.com/g/p.git',
      ref: 'main',
      subpath: 'skills',
    })
    for (const bad of [
      'https://github.com/a',
      'https://gitlab.com/p',
      'https://gitlab.com/g/p/-/blob/main/x',
      'https://github.com/a/b/tree/main/x%2F..%2Fy',
    ])
      expect(() => parseGitSource(bad, 'git-url')).toThrow(SkillError)
  })

  test('fetches one commit without submodules, file or ext transports on every git call', async () => {
    const sha = 'f'.repeat(40)
    const calls: string[][] = []
    const git = async (args: readonly string[]) => {
      calls.push([...args])
      if (args.includes('rev-parse')) return `${sha}\n`
      if (args.includes('ls-files'))
        return `100644 ${'a'.repeat(40)} 0\tskills/x/SKILL.md\u0000160000 ${'b'.repeat(40)} 0\tskills/y\u0000`
      return ''
    }
    const source = { type: 'github', url: 'https://github.com/a/b.git' } as const
    expect(await fetchGitSource(source, { dir: '/tmp/x', git })).toEqual({
      commit: sha,
      gitlinks: ['skills/y'],
    })
    expect(calls.map((args) => args.find((arg) => !arg.includes('=') && arg !== '-c'))).toEqual([
      'init',
      '-C',
      '-C',
      '-C',
      '-C',
    ])
    for (const args of calls) {
      const command = args.findIndex((arg) => arg === 'init' || arg === '-C')
      const config = args.slice(0, command)
      for (const entry of ['protocol.file.allow=never', 'protocol.ext.allow=never'])
        expect(config).toContain(entry)
    }
    const fetch = calls.find((args) => args.includes('fetch'))!
    expect(fetch).toContain('--no-recurse-submodules')
    expect(fetch.slice(-3)).toEqual(['--', 'https://github.com/a/b.git', 'HEAD'])
    calls.length = 0
    await fetchGitSource(source, { dir: '/tmp/x', git, ref: 'v1.2' })
    expect(calls.find((args) => args.includes('fetch'))!.at(-1)).toBe('v1.2')
    for (const ref of ['--upload-pack=x', 'a..b', 'main:refs/heads/x', 'HEAD@{1}', '../x'])
      await expect(fetchGitSource(source, { dir: '/tmp/x', git, ref })).rejects.toMatchObject({
        code: 'unsafe-path',
      })
    await expect(
      fetchGitSource(source, { dir: '/tmp/x', git, ref: 'e'.repeat(40) })
    ).rejects.toMatchObject({ code: 'upstream' })
    expect(SUBMODULES_NOT_FETCHED).toBe(
      'This skill uses git submodules, which ADEA does not fetch.'
    )
  })

  test('git runs without prompts and without a transport allowlist from the environment', () => {
    const env = gitEnv({ PATH: '/bin', GIT_ALLOW_PROTOCOL: 'file:ext', GIT_DIR: '/elsewhere' })
    expect(env).toEqual({
      PATH: '/bin',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_LFS_SKIP_SMUDGE: '1',
    })
  })

  test('a failed git fetch is offline only when the network failed', () => {
    const gitError = (stderr: string, extra: Record<string, unknown> = {}) =>
      Object.assign(new Error(`Command failed: git ls-remote\n${stderr}`), extra)
    for (const stderr of [
      "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
      "fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443",
      'getaddrinfo ENOTFOUND github.com',
      "fatal: unable to access 'https://github.com/a/b.git/': CONNECT tunnel failed, response 502",
    ])
      expect(gitFailure(gitError(stderr)).code).toBe('offline')
    expect(gitFailure(gitError('', { killed: true, signal: 'SIGTERM' })).code).toBe('offline')
    for (const stderr of [
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found",
    ])
      expect(gitFailure(gitError(stderr)).code).toBe('upstream')
    expect(
      gitFailure(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }))
    ).toMatchObject({ code: 'upstream', message: 'git is not installed' })
  })

  test('a preview with an explicit ref is offline when its fetch cannot reach the host', async () => {
    const fetched: string[] = []
    const service = createSkillPreviewService({
      upstream: async () => ({}) as SkillsUpstream,
      stagingRoot: tmpdir(),
      git: async (args) => {
        if (!args.includes('fetch')) return ''
        fetched.push(args.at(-1)!)
        throw new Error(
          "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"
        )
      },
    })
    for (const input of [
      { source: 'a/b', ref: 'v1' },
      { source: 'https://github.com/a/b/tree/main/skills' },
      { source: 'a/b' },
    ])
      await expect(service.preview(input)).rejects.toMatchObject({ code: 'offline' })
    expect(fetched).toEqual(['v1', 'main', 'HEAD'])
  })

  test('reads licenses from frontmatter or a license file and flags restrictive terms', () => {
    expect(detectLicense([file('SKILL.md', '')], 'MIT')).toEqual({ spdx: 'MIT', status: 'known' })
    expect(detectLicense([file('LICENSE.txt', 'Apache License, Version 2.0')])).toEqual({
      spdx: 'Apache-2.0',
      file: 'LICENSE.txt',
      status: 'known',
    })
    expect(detectLicense([file('COPYING', 'GNU AFFERO GENERAL PUBLIC LICENSE')]).status).toBe(
      'restrictive'
    )
    expect(detectLicense([], 'CC-BY-NC-4.0').status).toBe('restrictive')
    expect(detectLicense([file('docs/LICENSE', 'MIT License')])).toEqual({ status: 'unknown' })
  })

  test('scripts are executables, script extensions or a scripts folder', () => {
    expect(hasScripts([file('SKILL.md', ''), file('ref.md', '')])).toBe(false)
    expect(hasScripts([file('tool', '', true)])).toBe(true)
    expect(hasScripts([file('helper.py', '')])).toBe(true)
    expect(hasScripts([file('scripts/notes.txt', '')])).toBe(true)
  })

  test('errors lose URL credentials and tokens and map to channel codes', () => {
    const token = ['ghp', '_', 'abcdefghijklmnop1234'].join('')
    expect(redactSecrets(`clone https://me:${token}@github.com/a/b failed (${token})`)).toBe(
      'clone https://***@github.com/a/b failed (***)'
    )
    expect(redactSecrets(['glpat', '-', 'abcdefgh12345678'].join(''))).toBe('***')
    expect(toChannelError(new SkillError('rate-limited', 'slow', 1500))).toEqual({
      code: 'limit_exceeded',
      retryable: true,
      message: 'slow',
      remediation: { action: 'rate-limited', parameters: { retryAfterMs: '1500' } },
    })
    expect(toChannelError(new SkillError('unsafe-path', 'no')).code).toBe('path_denied')
  })

  test('the upstream wrapper refuses another version and forces telemetry off', async () => {
    const seen: unknown[] = []
    const record = async (...args: unknown[]) => {
      seen.push(args.at(-1))
      return undefined as never
    }
    const fake = {
      version: '1.9.0',
      getSupportedAgents: () => [],
      detectAgents: record,
      resolveSource: record,
      installSkills: record,
      listSkills: record,
      removeSkills: record,
      isDiagnostic: () => false,
    } as unknown as Parameters<typeof wrapSkillsModule>[0]
    expect(() => wrapSkillsModule({ ...fake, version: '2.0.0' })).toThrow(SkillError)
    const wrapped = wrapSkillsModule(fake)
    await wrapped.resolveSource('x', { config: { telemetry: true } })
    await wrapped.installSkills('x', { telemetry: true } as never)
    await wrapped.removeSkills(['x'], { telemetry: true } as never)
    expect(seen).toEqual([
      { config: { telemetry: false } },
      { telemetry: false, config: { telemetry: false } },
      { telemetry: false, config: { telemetry: false } },
    ])
  })
})
