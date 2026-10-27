import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')

for (const mode of ['success', 'package', 'coverage', 'signal'] as const) {
  test(`unit task gate reports ${mode}`, () => {
    const fixture = mkdtempSync(join(tmpdir(), 'adea-unit-gate-'))
    try {
      mkdirSync(join(fixture, 'packages/unit'), { recursive: true })
      mkdirSync(join(fixture, 'apps'))
      mkdirSync(join(fixture, 'scripts'))
      const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), directoryLink)
      symlinkSync(join(root, 'scripts'), join(fixture, 'source-scripts'), directoryLink)
      for (const file of ['vite.config.mjs', 'probe.mjs'])
        copyFileSync(join(root, 'scripts/unit-gate-fixtures', file), join(fixture, file))
      copyFileSync(
        join(root, 'scripts/unit-gate-fixtures/orch-toolchain.mjs'),
        join(fixture, 'scripts/orch-toolchain.mjs')
      )
      writeFileSync(
        join(fixture, 'package.json'),
        JSON.stringify({
          name: 'unit-gate-fixture',
          private: true,
          workspaces: ['packages/*'],
          scripts: { 'test:coverage': 'node probe.mjs coverage' },
        })
      )
      writeFileSync(
        join(fixture, 'packages/unit/package.json'),
        JSON.stringify({
          name: '@fixture/unit',
          scripts: { test: 'node ../../probe.mjs package' },
        })
      )
      const result = spawnSync(
        'node',
        [join(root, 'node_modules/vite-plus/bin/vp'), 'run', '--no-cache', 'orch:unit'],
        {
          cwd: fixture,
          env: {
            ...process.env,
            PROBE_DIR: fixture,
            PROBE_FAIL: mode === 'package' || mode === 'coverage' ? mode : '',
            PROBE_SIGNAL: mode === 'signal' ? 'coverage' : '',
          },
          encoding: 'utf8',
          timeout: 30_000,
        }
      )
      expect(result.error).toBeUndefined()
      expect(existsSync(join(fixture, mode === 'package' ? 'package' : 'coverage'))).toBe(true)
      if (mode === 'success') {
        if (result.status !== 0)
          throw new Error(`fixture failed: ${result.stdout}\n${result.stderr}`)
        expect(result.status).toBe(0)
        expect(existsSync(join(fixture, 'package'))).toBe(true)
      } else {
        expect(result.status).not.toBe(0)
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 40_000)
}
