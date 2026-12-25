// The updater's status names the installed changelog by digest only; the dialog then asks the shell
// for the text. A shell that does not serve that command leaves the dialog without its changelog.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUpdater } from '@adea-ai/app-framework/desktop-updater'
import { desktopUpdateAdapter } from '@adea-ai/app-framework/update-adapter'

import { createCommandSurface } from '../shell/src/commands'

test('the version dialog gets the installed changelog through the shell', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-update-changelog-'))
  try {
    const changelog = '## 0.171.0\n\n- A fix people asked for.\n'
    const shell = createCommandSurface(dataDir, {
      updates: createUpdater({
        appName: 'Adea',
        repository: 'adea-ai/adea',
        currentVersion: '0.171.0',
        changelog,
        manager: null,
        restart: async () => {},
      }),
    })
    const dialog = desktopUpdateAdapter(async (command, args) => {
      const answer = await shell(command, args)
      if (!answer.ok) throw new Error(answer.error)
      return answer.value
    })
    expect(await dialog.getStatus()).toMatchObject({ currentVersion: '0.171.0', changelog })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
