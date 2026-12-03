// Approved roots on SSH machines, against a scripted machine: what a remote `git status` reports.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMachineRoots } from '../shell/src/herdr-core/machine-roots'
import type { Machines } from '../shell/src/herdr-core/machines'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const outcome = (stdout: string, code = 0) => ({
  code,
  signal: null,
  timedOut: false,
  truncated: false,
  stdout,
  stderr: '',
  ms: 1,
})

function machine(status: string): Machines {
  return {
    exec: async (_name: string, request: { argv: readonly string[] }) => {
      if (request.argv[0] === '/bin/sh') return outcome('R /srv/app\nK dir\n')
      if (request.argv.includes('rev-parse')) return outcome('/srv/app\n/srv/app/.git\n')
      if (request.argv.includes('status')) return outcome(status)
      return outcome('', 1)
    },
  } as unknown as Machines
}

describe('a remote git status', () => {
  test('a rename reports one entry, not a second one made of the path it came from', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const roots = createMachineRoots({
      machines: machine(
        [
          '## main...origin/main',
          'R  new name.txt',
          'old name.txt',
          ' M kept.txt',
          '?? fresh.txt',
          '',
        ].join('\0')
      ),
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', '/srv/app')
    expect(await roots.gitStatus(root.id, '')).toEqual({
      branch: 'main',
      entries: [
        { index: 'R', worktree: ' ', path: 'new name.txt' },
        { index: ' ', worktree: 'M', path: 'kept.txt' },
        { index: '?', worktree: '?', path: 'fresh.txt' },
      ],
    })
  })
})

describe('a root names its machine as a folder host', () => {
  test('derived on add and on reload, never written to the store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const storePath = join(dir, 'roots.json')
    const roots = createMachineRoots({ machines: machine(''), storePath })
    const root = await roots.add('box', '/srv/app')
    expect(root.hostId).toBe('ssh:box')
    expect(readFileSync(storePath, 'utf8')).not.toContain('hostId')
    const reloaded = createMachineRoots({ machines: machine(''), storePath })
    expect(reloaded.roots()[0]).toMatchObject({ id: root.id, hostId: 'ssh:box' })
  })
})
