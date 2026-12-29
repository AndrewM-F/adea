import { describe, expect, test } from 'bun:test'

import { createTerminalAccount } from '../shell/src/dev-runtime/terminal/terminal-account'

const FIRST = '00000000-0000-4000-8000-00000000000a'
const SECOND = '00000000-0000-4000-8000-00000000000b'

describe('Which account the running terminals belong to', () => {
  test('signing in to the same account again never counts as a switch', () => {
    const terminals = createTerminalAccount(FIRST)
    expect(terminals.became(FIRST)).toBe(false)
    // The workspace switch after it is an ordinary one too.
    expect(terminals.became(FIRST)).toBe(false)
  })

  test('another account replaces the first one once', () => {
    const terminals = createTerminalAccount(FIRST)
    expect(terminals.became(SECOND)).toBe(true)
    expect(terminals.became(SECOND)).toBe(false)
  })

  test('an account that cannot be told yet ends nothing, and is still told apart later', () => {
    const terminals = createTerminalAccount(FIRST)
    expect(terminals.became(undefined)).toBe(false)
    expect(terminals.became(SECOND)).toBe(true)
  })

  test('the sign-in after a sign-out keeps what was started signed out', () => {
    const terminals = createTerminalAccount(FIRST)
    terminals.signedOut()
    expect(terminals.became(SECOND)).toBe(false)
  })

  test('a start signed out has no account to replace', () => {
    expect(createTerminalAccount(undefined).became(FIRST)).toBe(false)
  })
})
