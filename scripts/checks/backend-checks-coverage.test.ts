import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Adea #287 A5: every workspace manifest has a disposition in `.adea/backend-checks.json`. The
// workspace globs come from the root package.json, so a new app or package cannot land without a
// recorded disposition, and a disposition cannot name a directory that is not a workspace.
const root = fileURLToPath(new URL('../..', import.meta.url))

async function workspaceRoots(pattern: string): Promise<string[]> {
  const parent = pattern.replace(/\/\*$/u, '')
  const entries = await readdir(join(root, parent), { withFileTypes: true })
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = `${parent}/${entry.name}`
    try {
      await readFile(join(root, dir, 'package.json'), 'utf8')
      found.push(dir)
    } catch {
      // A directory without a manifest is not a workspace package.
    }
  }
  return found
}

type Entry = { id: string; root: string; disposition?: string }

test('every workspace manifest is covered exactly once by the backend checks', async () => {
  const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    workspaces: string[]
  }
  const workspaces = (
    await Promise.all(rootManifest.workspaces.map((pattern) => workspaceRoots(pattern)))
  ).flat()
  expect(workspaces.length).toBeGreaterThan(0)

  const checks = JSON.parse(
    await readFile(join(root, '.adea/backend-checks.json'), 'utf8')
  ) as Record<string, unknown>
  const entries = Object.values(checks).flatMap((value) =>
    Array.isArray(value)
      ? (value.filter((item) => item && typeof item === 'object') as Entry[])
      : []
  )
  const covered = entries.map((entry) => entry.root)

  const uncovered = workspaces.filter((dir) => !covered.includes(dir))
  const duplicated = covered.filter((dir, index) => covered.indexOf(dir) !== index)
  // The host preflight is deliberately a checked tooling target, not a workspace.
  const host = entries.find((entry) => entry.id === 'sim-host-preflight')
  expect(host).toMatchObject({
    root: 'scripts/build',
    runtime: 'node',
    tsconfig: 'tsconfig.host.json',
    effect: true,
  })
  await expect(readFile(join(root, 'tsconfig.host.json'), 'utf8')).resolves.toContain(
    'scripts/build'
  )
  const dangling = covered.filter((dir) => dir !== host!.root && !workspaces.includes(dir))
  expect({ uncovered, duplicated, dangling }).toEqual({
    uncovered: [],
    duplicated: [],
    dangling: [],
  })
})
