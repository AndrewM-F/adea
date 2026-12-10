import { expect, test } from 'bun:test'
import { foregroundProgramLabel } from '../shell/src/dev-runtime/terminal/foreground-program-label'

test('recovery exposes only the foreground program name, never expanded process arguments', () => {
  const terminal = {
    pid: 10,
    foreground: {
      pid: 20,
      name: '/opt/local/bin/codex',
      argv: ['codex', '--credential', 'synthetic-value-not-for-display'],
    },
  }
  expect(foregroundProgramLabel(terminal)).toBe('codex')
})

test('does not label the shell itself, missing foreground state, or a malformed name', () => {
  expect(foregroundProgramLabel({ pid: 10, foreground: { pid: 10, name: 'zsh' } })).toBeUndefined()
  expect(foregroundProgramLabel({ pid: 10, foreground: null })).toBeUndefined()
  expect(
    foregroundProgramLabel({ pid: 10, foreground: { pid: 20, name: 'program\npayload' } })
  ).toBeUndefined()
})
