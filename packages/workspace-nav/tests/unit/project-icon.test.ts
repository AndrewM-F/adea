import { describe, expect, test } from 'bun:test'
import { Briefcase, Folder, Server, Utensils } from '@lucide/solid'

import { resolveShellIcon } from '@adea-ai/ui/components/composites/icon-picker'
import { DEFAULT_PROJECT_ICON_KEY } from '../../src/project-identity-fields'
import { projectIconFor } from '../../src/project-icon'

describe('projectIconFor', () => {
  test('a project without an icon key wears the default folder', () => {
    expect(DEFAULT_PROJECT_ICON_KEY).toBe('folder')
    expect(projectIconFor(undefined)).toBe(Folder)
    expect(projectIconFor('')).toBe(Folder)
    // The default key is in the curated set, so it resolves through the picker's own table.
    expect(typeof projectIconFor(DEFAULT_PROJECT_ICON_KEY)).toBe('function')
  })

  test('a machine wears the server glyph', () => {
    // "server" is in the curated set, so it is the picker's own (fast) glyph;
    // a free-text machine key falls back to lucide's Server.
    expect(projectIconFor('server')).toBe(resolveShellIcon('server'))
    expect(projectIconFor('machine-room')).toBe(Server)
  })

  test('older free-text keys keep their themed glyph', () => {
    expect(projectIconFor('kitchen')).toBe(Utensils)
    expect(projectIconFor('office-work')).toBe(Briefcase)
  })

  test('an unknown key falls back to the folder rather than an empty tile', () => {
    expect(projectIconFor('zzz-unknown')).toBe(Folder)
  })
})
