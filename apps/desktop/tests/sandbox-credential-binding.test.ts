// sbx's anthropic approval, added by ADEA so `/login` works inside a sandbox (Dec 11 feedback:
// HTTP 401 from the sandbox proxy, "no authorizing binding"). A person's own entry is kept.
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureAnthropicBinding,
  sbxCredentialsFile,
} from '../shell/src/dev-runtime/execution/sandbox/credential-binding'

const dir = mkdtempSync(join(tmpdir(), 'adea-sbx-credentials-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const file = () => join(dir, `${n++}`, 'credentials.yaml')

const DOMAINS =
  '[api.anthropic.com, console.anthropic.com, claude.ai, platform.claude.com, mcp-proxy.anthropic.com]'

test('sbx keeps its approvals in ~/.config/sbx, or %APPDATA%\\sbx on Windows', () => {
  expect(sbxCredentialsFile('linux', {}, '/home/me')).toBe('/home/me/.config/sbx/credentials.yaml')
  expect(sbxCredentialsFile('darwin', {}, '/Users/me')).toBe(
    '/Users/me/.config/sbx/credentials.yaml'
  )
  expect(sbxCredentialsFile('win32', { APPDATA: 'C:\\AppData' }, 'C:\\me')).toContain('sbx')
  expect(sbxCredentialsFile('win32', {}, 'C:\\me')).toBeUndefined()
})

test('a computer with no approvals gets the anthropic one, owner-only', () => {
  const path = file()
  expect(ensureAnthropicBinding(path)).toBe('added')
  expect(readFileSync(path, 'utf8')).toBe(
    [
      'bindings:',
      '  anthropic:',
      '    apiKey:',
      `      domains: ${DOMAINS}`,
      '    oauth:',
      `      domains: ${DOMAINS}`,
      '',
    ].join('\n')
  )
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(ensureAnthropicBinding(path)).toBe('present')
})

test("other approvals stay as they are, and the person's own anthropic entry is never changed", () => {
  const path = file()
  ensureAnthropicBinding(path)
  const own = join(dir, 'own.yaml')
  const mine =
    'bindings:\n    anthropic:\n        apiKey:\n            domains: [api.anthropic.com]\n'
  writeFileSync(own, mine)
  expect(ensureAnthropicBinding(own)).toBe('present')
  expect(readFileSync(own, 'utf8')).toBe(mine)

  const other = join(dir, 'other.yaml')
  writeFileSync(
    other,
    '# mine\nbindings:\n    github:\n        apiKey:\n            domains: [github.com]\nversion: 2\n'
  )
  expect(ensureAnthropicBinding(other)).toBe('added')
  const text = readFileSync(other, 'utf8')
  expect(text).toStartWith('# mine\nbindings:\n    anthropic:\n        apiKey:\n')
  expect(text).toContain(
    '    github:\n        apiKey:\n            domains: [github.com]\nversion: 2\n'
  )

  const none = join(dir, 'none.yaml')
  writeFileSync(none, 'version: 2')
  expect(ensureAnthropicBinding(none)).toBe('added')
  expect(readFileSync(none, 'utf8')).toStartWith('version: 2\nbindings:\n  anthropic:\n')

  const flow = join(dir, 'flow.yaml')
  writeFileSync(flow, 'bindings: {}\n')
  expect(ensureAnthropicBinding(flow)).toBe('skipped')
  expect(readFileSync(flow, 'utf8')).toBe('bindings: {}\n')
})
