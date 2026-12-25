import { expect, test } from 'bun:test'
import * as shortcuts from '@adea-ai/dev-view/shortcuts'
import type { AppDefinition } from '@adea-ai/app-sdk/define'

import { commandForKeys } from '../src/lib/app-command-keys'

const press = (key: string, modifiers: Partial<KeyboardEvent> = {}) =>
  ({
    key,
    code: '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...modifiers,
  }) as KeyboardEvent
const ctrl = { ctrlKey: true }

test('keys run a command of the open app, and never take ADEA’s own or the ones that edit', () => {
  shortcuts.setShortcutPlatform('other')
  const taken = shortcuts
    .effectiveShortcuts()
    .find((entry) => entry.scope === 'app' && entry.chord?.ctrl)!.chord!
  const commands = [
    { id: 'export', title: 'Export', shortcut: 'mod+alt+shift+e', run: () => undefined },
    { id: 'copy', title: 'Copy', shortcut: 'mod+c', run: () => undefined },
    { id: 'plain', title: 'Plain', shortcut: 'e', run: () => undefined },
    { id: 'key', title: 'Key', shortcut: 'f7', run: () => undefined },
    { id: 'adea', title: 'ADEA', shortcut: shortcuts.formatChord(taken), run: () => undefined },
    { id: 'broken', title: 'Broken', shortcut: 'hyper+k', run: () => undefined },
  ]
  const app = { id: 'dev.me.notes', name: 'Notes', commands } as unknown as AppDefinition
  const run = (event: KeyboardEvent) => commandForKeys(app, event, shortcuts)?.id
  expect(run(press('E', { ...ctrl, altKey: true, shiftKey: true }))).toBe('export')
  expect(run(press('F7'))).toBe('key')
  expect(run(press('c', ctrl))).toBeUndefined()
  expect(run(press('e'))).toBeUndefined()
  expect(
    run(
      press(taken.key, {
        ctrlKey: Boolean(taken.ctrl),
        altKey: Boolean(taken.alt),
        shiftKey: Boolean(taken.shift),
      })
    )
  ).toBeUndefined()
  expect(commandForKeys(undefined, press('F7'), shortcuts)).toBeUndefined()
  shortcuts.setShortcutPlatform(undefined)
})
