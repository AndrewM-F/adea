import { expect, test } from 'bun:test'

import { signInRows, signInStatusText } from '../../src/harness-sign-ins-model'

test('sign-in rows follow the harnesses discovery found', () => {
  const rows = signInRows([
    { harnessId: 'claude-code', displayName: 'Claude Code', accountHosts: [], auth: 'ready' },
  ])
  expect(rows.map((row) => [row.provider.name, row.state])).toEqual([
    ['Anthropic', 'signed_in'],
    ['OpenAI', 'not_installed'],
  ])
  expect(signInStatusText(rows[1]!)).toBe('Install Codex to sign in')
  expect(
    signInRows([
      { harnessId: 'codex', displayName: 'Codex', accountHosts: [], auth: 'expired' },
    ])[1]!.state
  ).toBe('expired')
})
