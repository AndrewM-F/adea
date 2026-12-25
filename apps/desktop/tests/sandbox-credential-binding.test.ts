// sbx's anthropic approval, added by ADEA so `/login` works inside a sandbox (Dec 11 feedback:
// HTTP 401 from the sandbox proxy, "no authorizing binding"). A person's own entry is kept.
import { afterAll, expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureAnthropicBinding,
  ensureBinding,
  sbxCredentialsFile,
  signInServices,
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

test('the file stays one sbx can read: an empty `{}`, a flow document, a quoted entry', () => {
  const empty = join(dir, 'empty.yaml')
  writeFileSync(empty, '{}\n')
  expect(ensureAnthropicBinding(empty)).toBe('added')
  expect(Bun.YAML.parse(readFileSync(empty, 'utf8'))).toMatchObject({
    bindings: { anthropic: { oauth: { domains: expect.arrayContaining(['claude.ai']) } } },
  })
  for (const [name, text] of [
    ['document', '{"version": 2}\n'],
    ['quoted-top', '"bindings":\n  github: {}\n'],
  ] as const) {
    const path = join(dir, `${name}.yaml`)
    writeFileSync(path, text)
    expect(ensureAnthropicBinding(path)).toBe('skipped')
    expect(readFileSync(path, 'utf8')).toBe(text)
  }
  const quoted = join(dir, 'quoted.yaml')
  writeFileSync(quoted, 'bindings:\n  "anthropic":\n    apiKey: {}\n')
  expect(ensureAnthropicBinding(quoted)).toBe('present')
})

// Codex too (Andrew, Dec 11): its ChatGPT sign-in goes through the same proxy, as `openai`.
test("Codex gets the openai approval beside Claude Code's; only agent kits ask for one", () => {
  expect(
    signInServices([
      'docker.io/sbx/codex-mixin:latest',
      'docker.io/sbx/claude-mixin:latest',
      'docker.io/sbx/codex-mixin@sha256:00',
      'docker.io/sbx/cursor-mixin:latest',
    ])
  ).toEqual(['openai', 'anthropic'])
  const path = file()
  expect(ensureBinding(path, 'anthropic')).toBe('added')
  expect(ensureBinding(path, 'openai')).toBe('added')
  expect(ensureBinding(path, 'openai')).toBe('present')
  const text = readFileSync(path, 'utf8')
  expect(text).toStartWith('bindings:\n  openai:\n    apiKey:\n')
  expect(text).toContain(
    '    oauth:\n      domains: [api.openai.com, openai.com, auth.openai.com, chatgpt.com, www.chatgpt.com]\n  anthropic:\n'
  )
  // A service whose name starts another's is still its own.
  const own = join(dir, 'prefix.yaml')
  writeFileSync(own, 'bindings:\n  openai-compatible:\n    apiKey:\n      domains: [x.example]\n')
  expect(ensureBinding(own, 'openai')).toBe('added')
})

test.skipIf(process.platform === 'win32')(
  'a full disk leaves the approvals a person has, and a linked file stays linked',
  () => {
    const home = join(dir, 'full')
    mkdirSync(home)
    const real = join(home, 'dotfiles.yaml')
    const link = join(home, 'credentials.yaml')
    const mine = `bindings:\n${Array.from({ length: 200 }, (_, i) => `  service-${i}:\n    apiKey: {}\n`).join('')}`
    writeFileSync(real, mine)
    chmodSync(real, 0o640)
    symlinkSync(real, link)
    const module = new URL(
      '../shell/src/dev-runtime/execution/sandbox/credential-binding.ts',
      import.meta.url
    ).pathname
    const script = `import { ensureAnthropicBinding } from ${JSON.stringify(module)}
      console.log(ensureAnthropicBinding(${JSON.stringify(link)}))`
    // The disk takes the first blocks of a write and refuses the rest.
    const child = Bun.spawnSync({
      cmd: ['sh', '-c', `trap '' XFSZ; ulimit -f 4; exec "$0" -e "$1"`, process.execPath, script],
      stderr: 'inherit',
    })
    expect(child.stdout.toString().trim()).toBe('skipped')
    expect(readFileSync(real, 'utf8')).toBe(mine)
    expect(readdirSync(home).toSorted()).toEqual(['credentials.yaml', 'dotfiles.yaml'])

    expect(ensureAnthropicBinding(link)).toBe('added')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(real, 'utf8')).toContain('service-199:')
    expect(statSync(real).mode & 0o777).toBe(0o640)
  }
)
