import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PACKAGE_PREFIX } from './flatpak-recipe.ts'

const script = resolve(import.meta.dir, 'flatpak-package.sh')

/** Runs the script with stand-ins for the named tools; a stand-in answers with its exit code. */
const run = (args: string[], tools: Record<string, number> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'flatpak-package-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const [name, code] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexit ${code}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const out = join(dir, 'out')
  const result = spawnSync('bash', [script, ...args.map((arg) => (arg === 'OUT' ? out : arg))], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  })
  return { ...result, wrote: existsSync(out) }
}

const TOOLS = { bun: 0, curl: 0, flatpak: 0, 'flatpak-builder': 0, bwrap: 0 }

test('the arguments must name a new folder, an https feed and a release tag', () => {
  expect(run([]).status).toBe(2)
  expect(run(['relative']).status).toBe(2)
  expect(run(['OUT', '--feed', 'http://example.com']).status).toBe(2)
  expect(run(['OUT', '--publish', 'yes']).status).toBe(2)
  const badTag = run(['OUT', '--tag', 'v1.2.3/../x'])
  expect(badTag.status).toBe(1)
  expect(badTag.stdout).toContain('refusing: invalid release tag')
})

test('a machine without user namespaces is refused before anything is fetched', () => {
  const result = run(['OUT', '--tag', 'v1.2.3'], { ...TOOLS, bwrap: 1, curl: 9 })
  expect(result.status).toBe(1)
  expect(result.stdout).toContain('does not allow user namespaces')
  expect(result.wrote).toBe(false)
})

test('the build job keeps the package only after it ran, under its tag, and holds no secret', () => {
  const workflow = readFileSync(
    resolve(import.meta.dir, '../../.github/workflows/flatpak-package.yml'),
    'utf8'
  )
  expect(workflow).toContain('scripts/release/flatpak-package.sh')
  expect(workflow).toContain('contents: read')
  expect(workflow).not.toContain('secrets.')
  const kept = workflow.indexOf(`name: ${PACKAGE_PREFIX}\${{ steps.build.outputs.tag }}`)
  expect(kept).toBeGreaterThan(workflow.indexOf('flatpak run --command='))
  expect(workflow.slice(kept)).toContain('if-no-files-found: error')
})
