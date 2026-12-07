// Andrew, Dec 4: "There's really no need to archive a session if there's no activity... if I don't
// have any agent prompts anywhere in that session, it's irrelevant as well. Be strict on what we
// save." Only an agent prompt makes a session worth an archive entry: the predicate, the terminal
// line reading that tells a prompt from Enter on a menu, and which terminal lines are prompts.
import { describe, expect, test } from 'bun:test'

import {
  terminalHostsAgent,
  worthArchiving,
} from '../shell/src/dev-runtime/project-session/archive-policy'
import { scanSubmittedText } from '../shell/src/dev-runtime/terminal/register'

const encoder = new TextEncoder()

/** Feeds chunks through one writer and returns how many submitted a line of text. */
function submittedLines(...chunks: string[]): number {
  let pending = false
  let count = 0
  for (const chunk of chunks) {
    const scanned = scanSubmittedText(encoder.encode(chunk), pending)
    pending = scanned.pending
    if (scanned.submitted) count += 1
  }
  return count
}

describe('worthArchiving', () => {
  test('only an explicit no-prompt record is empty; an unknown one is kept', () => {
    expect(worthArchiving({ hasActivity: true })).toBe(true)
    expect(worthArchiving({ hasActivity: false })).toBe(false)
    expect(worthArchiving({})).toBe(true)
  })

  test('a Sandbox session is always kept: only Delete removes its sandbox (#336 Q18)', () => {
    expect(worthArchiving({ hasActivity: false, executionMode: 'sandbox' })).toBe(true)
  })

  test('a Worktree session is always kept: its worktree outlives the archive (#336 Q32)', () => {
    expect(worthArchiving({ hasActivity: false, executionMode: 'worktree' })).toBe(true)
    expect(worthArchiving({ hasActivity: false, executionMode: 'local' })).toBe(false)
  })
})

describe('terminalHostsAgent', () => {
  const session = 'session-a'
  const runs = [
    { runtimeSessionId: session, terminalId: 'agent-tty', state: 'working' as const },
    { runtimeSessionId: session, terminalId: 'done-tty', state: 'completed' as const },
    { runtimeSessionId: 'session-b', terminalId: 'other-tty', state: 'awaiting_input' as const },
    { runtimeSessionId: session, state: 'working' as const },
  ]

  test('a line to a live agent in that terminal is a prompt', () => {
    expect(terminalHostsAgent(runs, session, 'agent-tty')).toBe(true)
  })

  test('a plain shell, an agent that has ended, or another session’s agent is not', () => {
    expect(terminalHostsAgent(runs, session, 'shell-tty')).toBe(false)
    expect(terminalHostsAgent(runs, session, 'done-tty')).toBe(false)
    expect(terminalHostsAgent(runs, session, 'other-tty')).toBe(false)
    expect(terminalHostsAgent([], session, 'agent-tty')).toBe(false)
  })
})

describe('scanSubmittedText', () => {
  test('text then Enter submits, in one chunk or across keystrokes', () => {
    expect(submittedLines('fix the tests\r')).toBe(1)
    expect(submittedLines('f', 'i', 'x', '\r')).toBe(1)
    expect(submittedLines('one\r', 'two\n')).toBe(2)
  })

  test('Enter alone, or after arrow keys and other escape sequences, submits nothing', () => {
    expect(submittedLines('\r')).toBe(0)
    expect(submittedLines('\x1b[B', '\x1b[B', '\r')).toBe(0)
    expect(submittedLines('\x1bOA\r')).toBe(0)
    // A focus report and an OSC reply are not typed text either.
    expect(submittedLines('\x1b[I\x1b]11;rgb:0000/0000/0000\x07\r')).toBe(0)
  })

  test('text cleared with Ctrl-C or Ctrl-U before Enter submits nothing', () => {
    expect(submittedLines('oops', '\x03', '\r')).toBe(0)
    expect(submittedLines('oops\x15\r')).toBe(0)
  })

  test('a bracketed paste then Enter (the Chat UI typing into an agent CLI) submits', () => {
    expect(submittedLines('\x1b[200~explain this repo\x1b[201~', '\r')).toBe(1)
  })
})
