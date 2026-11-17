import { describe, expect, test } from 'bun:test'

import { parseShellEvent } from '../src/terminal/command-blocks'
import {
  formatClock,
  gitDiffSummary,
  gitStatusSummary,
  otherVcs,
  remoteLogin,
  remoteWebUrl,
  reviewRequest,
  subshell,
} from '../src/terminal/prompt-context'

describe('prompt context chips', () => {
  test('git status reads ahead, behind and changed files', () => {
    expect(gitStatusSummary('+2 -1 3')?.label).toBe('↑2 ↓1 ●3')
    expect(gitStatusSummary(' 4')?.label).toBe('●4')
    expect(gitStatusSummary('+0 -0 0')).toBeUndefined()
    expect(gitStatusSummary('nonsense')).toBeUndefined()
    expect(gitStatusSummary(undefined)).toBeUndefined()
  })

  test('git diff stats read the shortstat line', () => {
    expect(gitDiffSummary(' 3 files changed, 10 insertions(+), 2 deletions(-)')?.label).toBe(
      '+10 −2'
    )
    expect(gitDiffSummary(' 1 file changed, 1 deletion(-)')?.label).toBe('+0 −1')
    expect(gitDiffSummary('')).toBeUndefined()
  })

  test('a pull or merge request links to its page on the remote', () => {
    expect(remoteWebUrl('git@gitlab.com:group/sub/repo.git')).toBe(
      'https://gitlab.com/group/sub/repo'
    )
    expect(remoteWebUrl('ssh://git@example.com:2222/team/repo.git')).toBe(
      'https://example.com/team/repo'
    )
    expect(remoteWebUrl('https://token@github.com/owner/repo')).toBe(
      'https://github.com/owner/repo'
    )
    expect(remoteWebUrl('/local/path')).toBeUndefined()
    expect(reviewRequest('git@github.com:owner/repo.git|12')).toEqual({
      kind: 'pull',
      number: 12,
      label: '#12',
      href: 'https://github.com/owner/repo/pull/12',
    })
    expect(reviewRequest('https://gitlab.com/adea/app.git|348')).toEqual({
      kind: 'merge',
      number: 348,
      label: '!348',
      href: 'https://gitlab.com/adea/app/-/merge_requests/348',
    })
    expect(reviewRequest('git@gitlab.com:a/b.git|0')).toBeUndefined()
    expect(reviewRequest('no-number')).toBeUndefined()
  })

  test('Jujutsu, Mercurial and SVN show their branch', () => {
    expect(otherVcs('jj:main')).toEqual({ tool: 'jj', label: 'main' })
    expect(otherVcs('hg:feature')).toEqual({ tool: 'hg', label: 'feature' })
    expect(otherVcs('svn:^/trunk/src')).toEqual({ tool: 'svn', label: 'trunk' })
    expect(otherVcs('svn:^/branches/release-2/lib')).toEqual({ tool: 'svn', label: 'release-2' })
    expect(otherVcs('git:main')).toBeUndefined()
    expect(otherVcs('jj:')).toBeUndefined()
  })

  test('a running ssh, mosh or et command names its host', () => {
    expect(remoteLogin('ssh -p 2222 -i key me@box')).toBe('me@box')
    expect(remoteLogin('env TERM=xterm mosh box')).toBe('box')
    expect(remoteLogin('ssh -v -- host')).toBe('host')
    expect(remoteLogin('scp a b')).toBeUndefined()
    expect(remoteLogin(undefined)).toBeUndefined()
  })

  test('a shell started inside the shell is a subshell; a script run is not', () => {
    expect(subshell('bash')).toBe('bash')
    expect(subshell('/bin/zsh -l')).toBe('zsh')
    expect(subshell('bash -c "echo hi"')).toBeUndefined()
    expect(subshell('bash build.sh')).toBeUndefined()
    expect(subshell('nix develop .#app')).toBe('nix develop')
    expect(subshell('poetry shell')).toBe('poetry shell')
    expect(subshell('poetry install')).toBeUndefined()
  })

  test('date and time on 12 and 24 hour clocks', () => {
    const now = new Date(2026, 10, 17, 13, 5)
    expect(formatClock(now, 'time24', 'en-GB')).toBe('13:05')
    expect(formatClock(now, 'time12', 'en-US')).toMatch(/^1:05\sPM$/)
    expect(formatClock(now, 'date', 'en-US')).toBe('Tue, Nov 17')
  })

  test('X events carry one known field each', () => {
    expect(parseShellEvent('X;k8s=dev=east')).toEqual({
      kind: 'X',
      field: 'k8s',
      value: 'dev=east',
    })
    expect(parseShellEvent('X;venv=')).toEqual({ kind: 'X', field: 'venv', value: '' })
    expect(parseShellEvent('X;bogus=1')).toBeNull()
    expect(parseShellEvent('X;=1')).toBeNull()
  })
})
