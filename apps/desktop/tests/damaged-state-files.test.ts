import { afterEach, beforeEach, expect, spyOn, test, type Mock } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { emptyDesignState } from '../../../packages/types/src/dev-runtime'
import { OCTY_DEFAULT_SPEND_CAP_USD } from '../../../packages/types/src/octy-spend-cap'
import { APP_STORAGE_FILE, createAppStorage } from '../shell/src/app-packages/storage'
import { createAppSourceStore } from '../shell/src/app-packages/sources'
import { createDesignStore } from '../shell/src/dev-runtime/design/store'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createMachineMeta } from '../shell/src/herdr-core/machine-meta'
import { createMachineRoots } from '../shell/src/herdr-core/machine-roots'
import type { Machines } from '../shell/src/herdr-core/machines'
import { createPiHostSpendCaps } from '../shell/src/pi-device/spend-cap'

let root: string
let warn: Mock<typeof console.warn>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'damaged-state-'))
  warn = spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

/** Each store that rewrites its whole file on the next save: what the person had must outlive it. */
const stores: Record<string, { file: string; open: (path: string) => unknown }> = {
  'design canvases': {
    file: 'state.json',
    open: (path) => {
      const store = createDesignStore({ path })
      store.state()
      store.save(emptyDesignState)
    },
  },
  "an app's stored values": {
    file: APP_STORAGE_FILE,
    open: (path) => createAppStorage(() => dirname(path)).set('app', 'key', 1),
  },
  'app sources': {
    file: 'sources.json',
    open: (path) =>
      createAppSourceStore({
        root: dirname(path),
        builtIn: [],
        vault: createInMemoryVaultKeyStore(),
      }).list(),
  },
  'spend caps': {
    file: 'spend-cap.json',
    open: (path) => createPiHostSpendCaps(path).setCapUsd('workspace', OCTY_DEFAULT_SPEND_CAP_USD),
  },
  'machine names': { file: 'meta.json', open: (path) => createMachineMeta({ storePath: path }) },
  'approved machine folders': {
    file: 'roots.json',
    open: (path) => createMachineRoots({ machines: {} as Machines, storePath: path }),
  },
}

for (const [name, { file, open }] of Object.entries(stores))
  test(`a cut-off file of ${name} is kept when a new one takes its place`, () => {
    const path = join(root, file)
    writeFileSync(path, '{"mine":["cut')
    open(path)
    const kept = readdirSync(root).filter((entry) => entry.startsWith(`${basename(path)}.corrupt-`))
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(root, kept[0]!), 'utf8')).toBe('{"mine":["cut')
  })
