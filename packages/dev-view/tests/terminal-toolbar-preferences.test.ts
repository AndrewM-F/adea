import { describe, expect, test } from 'bun:test'
import type { DevCommand, DevReply, Scope, ShellProfile } from '@adea-ai/types/dev-runtime'

import { listShellProfiles } from '../src/terminal/shell-profiles'
import {
  DEFAULT_TOOLBAR_PREFERENCES,
  parseToolbarPreferences,
  readToolbarPreferences,
  resolveDefaultShellProfileId,
  setDefaultShellProfile,
  writeToolbarPreferences,
} from '../src/terminal/toolbar-preferences'

const ZSH = '00000000-0000-4000-8000-00000000d001'
const BASH = '00000000-0000-4000-8000-00000000d002'

function memoryStorage(initial?: string) {
  let value = initial ?? null
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next
    },
    value: () => value,
  }
}

describe('toolbar preferences', () => {
  test('default to no saved shell', () => {
    expect(parseToolbarPreferences(null)).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(DEFAULT_TOOLBAR_PREFERENCES.defaultShellProfileId).toBeUndefined()
  })

  test('set the default shell without mutating the input', () => {
    const saved = setDefaultShellProfile(DEFAULT_TOOLBAR_PREFERENCES, BASH)
    expect(saved.defaultShellProfileId).toBe(BASH)
    expect(DEFAULT_TOOLBAR_PREFERENCES.defaultShellProfileId).toBeUndefined()
    expect(setDefaultShellProfile(saved, undefined).defaultShellProfileId).toBeUndefined()
    expect(setDefaultShellProfile(saved, 'not-a-uuid').defaultShellProfileId).toBeUndefined()
  })

  test('round-trip through storage and tolerate damaged values', () => {
    const storage = memoryStorage()
    const preferences = setDefaultShellProfile(DEFAULT_TOOLBAR_PREFERENCES, ZSH)
    writeToolbarPreferences(preferences, storage)
    expect(readToolbarPreferences(storage)).toEqual(preferences)
    for (const damaged of [
      '{',
      '[]',
      '"x"',
      '{"items":5,"blocks":"no","defaultShellProfileId":7}',
    ]) {
      expect(parseToolbarPreferences(damaged)).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    }
  })

  test('storage that throws never breaks the toolbar', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(readToolbarPreferences(blocked)).toEqual(DEFAULT_TOOLBAR_PREFERENCES)
    expect(() => writeToolbarPreferences(DEFAULT_TOOLBAR_PREFERENCES, blocked)).not.toThrow()
  })

  test('a saved shell the host no longer advertises falls back to the host default', () => {
    const profiles = [{ id: ZSH }, { id: BASH }]
    expect(resolveDefaultShellProfileId(profiles, BASH)).toBe(BASH)
    expect(resolveDefaultShellProfileId(profiles, '00000000-0000-4000-8000-00000000d00f')).toBe(
      undefined
    )
    expect(resolveDefaultShellProfileId(profiles, undefined)).toBe(undefined)
  })
})

const reply = (command: DevCommand, value: unknown): DevReply =>
  ({ ok: true, value, commandId: command.commandId }) as unknown as DevReply

describe('listShellProfiles', () => {
  const scope: Scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const profile = { id: ZSH, label: 'zsh' } as unknown as ShellProfile
  test('returns the advertised profiles', async () => {
    const commands: DevCommand[] = []
    const profiles = await listShellProfiles({
      scope,
      execute: async (command) => {
        commands.push(command)
        return reply(command, { items: [profile] })
      },
    })
    expect(profiles).toEqual([profile])
    expect(commands[0]!.operation).toBe('dev.terminal.shellProfiles')
  })

  test('is empty on refusal, a thrown transport or an aborted read', async () => {
    expect(
      await listShellProfiles({
        scope,
        execute: async () => ({ ok: false, error: { code: 'unavailable' } }) as unknown as DevReply,
      })
    ).toEqual([])
    expect(
      await listShellProfiles({
        scope,
        execute: async () => {
          throw new Error('down')
        },
      })
    ).toEqual([])
    const controller = new AbortController()
    controller.abort()
    expect(
      await listShellProfiles({
        scope,
        signal: controller.signal,
        execute: async (command) => reply(command, { items: [profile] }),
      })
    ).toEqual([])
  })
})
