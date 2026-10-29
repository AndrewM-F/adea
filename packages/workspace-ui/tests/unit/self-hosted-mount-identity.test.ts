import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The self-hosted section attaches hosts to an account, so the account id it is given must come
// from the host's own session. The shell's bootstrap query is a shared cache that can outlive a
// sign-out, so the id is never derived from it. Settings has one mount, the frame's shared dialog
// (scripts/desktop-auth-boundary.test.ts pins the principal it passes); the rendered account-swap,
// guest-to-signed-in and late-response cases run in e2e/self-hosted-workspace-details.spec.ts.
const src = join(import.meta.dir, '../../src')

test('the standalone shell keeps no Settings mount that could read its bootstrap cache', () => {
  expect(readFileSync(join(src, 'conventional-workspace-shell.tsx'), 'utf8')).not.toContain(
    'WorkspaceSettings'
  )
})

test('the section shows no hosts without an account id', () => {
  const code = readFileSync(join(src, 'self-hosted-connections-section.tsx'), 'utf8')
  expect(code).toContain('when={props.accountId?.()}')
  expect(code).toContain('Self-hosted hosts need a signed-in account.')
})
