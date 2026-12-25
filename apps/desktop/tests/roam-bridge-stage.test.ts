import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sourceDigest, stageRoamBridge } from '../scripts/roam-bridge.ts'

const root = mkdtempSync(join(tmpdir(), 'roam-bridge-stage-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A repository with a bridge, as the plugins repository has one. */
function repository() {
  const path = join(root, 'plugins')
  const files = {
    'roam-bridge/bridge.ts': `import { word } from '../examples/roam-session-reader/word.ts'\nimport { Roam } from '@earendil-works/pi-roam/v1'\nconsole.log(word, Roam)\n`,
    'examples/roam-session-reader/word.ts': `export const word = 'shared'\n`,
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true })
    writeFileSync(join(path, name), text)
  }
  const sha256 = sourceDigest(path)
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: path,
      encoding: 'utf8',
    }).stdout.trim()
  git('init', '--quiet')
  git('add', '.')
  git('commit', '--quiet', '-m', 'bridge')
  return { path, pin: { commit: git('rev-parse', 'HEAD'), sha256 } }
}

test('only the pinned source is built, and a staged bridge is used again', async () => {
  const { path, pin } = repository()
  const directory = join(root, 'staged')
  const options = { pin, directory, repository: path }
  const target = await stageRoamBridge(options)
  const built = readFileSync(target, 'utf8')
  expect(built).toContain('shared')
  expect(built).toContain('@earendil-works/pi-roam/v1')
  expect(await stageRoamBridge({ ...options, repository: join(root, 'gone') })).toBe(target)

  const wrong = { ...pin, sha256: '0'.repeat(64) }
  await expect(stageRoamBridge({ ...options, pin: wrong })).rejects.toThrow(
    'does not match its pinned sha256'
  )
  expect(existsSync(target)).toBe(false)
})
