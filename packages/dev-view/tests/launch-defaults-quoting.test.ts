import { expect, test } from 'bun:test'

import { withLaunchDefaults } from '../src/terminal/launch-defaults'

const WORDS = [
  'a b',
  "it's",
  'C:\\Program Files\\x',
  'ends in \\',
  "\\' or \\\\ x",
  '"$HOME" `x`; *',
]
const SHELLS = ['bash', 'zsh', 'fish'].filter((shell) => Bun.which(shell))

test('extra words reach the command unchanged in every shell', () => {
  const line = withLaunchDefaults('claude', new Map([['claude-code', { args: WORDS, env: [] }]]))
  const words = line.slice('claude'.length)
  expect(SHELLS).toContain('bash')
  for (const shell of SHELLS) {
    const run = Bun.spawnSync([shell, '-c', `printf '%s\\n' ${words}`])
    expect({ shell, out: run.stdout.toString() }).toEqual({ shell, out: `${WORDS.join('\n')}\n` })
  }
})

test('a Windows path keeps its plain quotes', () => {
  const additions = new Map([['claude-code', { args: ['C:\\My Files\\x'], env: [] }]])
  expect(withLaunchDefaults('claude', additions)).toBe("claude 'C:\\My Files\\x'")
})
