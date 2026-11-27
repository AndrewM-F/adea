// GitButler state DTO: where Install gets GitButler (the official installer, or Flathub on Linux).
import { describe, expect, test } from 'bun:test'

import { decodeGitButlerState } from '../src/dev-runtime-gitbutler'

const state = {
  gitbutler: { state: 'missing' },
  testedVersion: '0.23.2',
  downloadMb: 86,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'pending',
  sessionBranches: [],
}

describe('decodeGitButlerState installSource', () => {
  test('is optional, so an older host still decodes', () => {
    expect(decodeGitButlerState(state)).toEqual(state)
  })

  test('accepts the installer and Flathub', () => {
    for (const installSource of ['installer', 'flathub'] as const)
      expect(decodeGitButlerState({ ...state, installSource }).installSource).toBe(installSource)
  })

  test('refuses any other source', () => {
    expect(() => decodeGitButlerState({ ...state, installSource: 'homebrew' })).toThrow()
  })
})
