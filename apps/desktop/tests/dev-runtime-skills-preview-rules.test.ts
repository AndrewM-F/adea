// Hermetic: which preview sources are accepted, how licenses, scripts and default branches are
// read, how errors are redacted, and the telemetry-off upstream wrapper. In-memory input only.
import { describe, expect, test } from 'bun:test'

import { SkillError, redactSecrets, toChannelError } from '../shell/src/dev-runtime/skills/errors'
import {
  classifyPreviewSource,
  detectLicense,
  gitFailure,
  hasScripts,
  resolveDefaultCommit,
} from '../shell/src/dev-runtime/skills/preview'
import { wrapSkillsModule } from '../shell/src/dev-runtime/skills/upstream'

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

  test('resolves the default branch to a commit with ls-remote', async () => {
    const calls: string[][] = []
    const sha = 'f'.repeat(40)
    expect(
      await resolveDefaultCommit('https://github.com/a/b.git', async (args) => {
        calls.push([...args])
        return `${sha}\tHEAD\n`
      })
    ).toBe(sha)
    expect(calls).toEqual([['ls-remote', '--', 'https://github.com/a/b.git', 'HEAD']])
    await expect(resolveDefaultCommit('x', async () => '')).rejects.toThrow(SkillError)
  })

  test('a failed ls-remote is offline only when the network failed', () => {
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
