import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAP_SCHEMA, checkMap, loadMap, runOffline } from './final-certification-gates.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

const GATES = ['adea#42', 'adea#130', 'adea#536', 'adea#475']

function tinyMap(rows, extra = {}) {
  return {
    schema: MAP_SCHEMA,
    gates: [
      {
        issue: 'adea#1',
        milestone: 'M0',
        title: 'Example gate',
        scope: 'Example scope.',
        rows,
        ...extra,
      },
    ],
  }
}

describe('final certification evidence map', () => {
  const map = loadMap(root)

  test('the repository map is valid', () => {
    expect(checkMap(map, root)).toEqual([])
  })

  test('it covers exactly the final gates, each with offline and live rows', () => {
    expect(map.gates.map((gate) => gate.issue)).toEqual(GATES)
    for (const gate of map.gates) {
      const lanes = new Set(gate.rows.map((row) => row.lane))
      expect(`${gate.issue}:${[...lanes].toSorted().join(',')}`).toBe(`${gate.issue}:live,offline`)
    }
  })

  test('offline rows that run in a package directory name files that exist there', () => {
    const problems = checkMap(
      tinyMap([
        {
          id: 'X1-01',
          requirement: 'r',
          lane: 'offline',
          cwd: 'apps/web',
          command: ['bun', 'test', 'test/nope.test.ts'],
        },
        { id: 'X1-02', requirement: 'r', lane: 'offline', cwd: 'apps/nope', command: ['true'] },
      ]),
      root
    )
    expect(problems).toContain('adea#1 X1-01: test/nope.test.ts does not exist')
    expect(problems).toContain('adea#1 X1-02: cwd apps/nope does not exist')
  })

  test('the human-readable map names every row of the machine map', () => {
    const doc = readFileSync(join(root, map.doc), 'utf8')
    for (const row of map.gates.flatMap((gate) => gate.rows)) {
      expect(`${row.id}:${doc.includes(row.id)}`).toBe(`${row.id}:true`)
    }
  })
})

describe('map validation', () => {
  test('refuses a retired architecture term in current scope', () => {
    const problems = checkMap(
      tinyMap([
        {
          id: 'X1-01',
          requirement: 'Run on the Self-hosted Compose simple profile.',
          lane: 'offline',
          command: ['true'],
        },
      ]),
      root
    )
    expect(problems.some((problem) => problem.includes('retired'))).toBe(true)
  })

  test('refuses an offline row that names a missing test file or package script', () => {
    const problems = checkMap(
      tinyMap([
        {
          id: 'X1-01',
          requirement: 'r',
          lane: 'offline',
          command: ['bun', 'test', 'tests/nope.test.mjs'],
        },
        {
          id: 'X1-02',
          requirement: 'r',
          lane: 'offline',
          command: ['bun', 'run', 'no:such:script'],
        },
      ]),
      root
    )
    expect(problems).toContain('adea#1 X1-01: tests/nope.test.mjs does not exist')
    expect(problems).toContain('adea#1 X1-02: package script no:such:script does not exist')
  })

  test('refuses a live row without an exact command or prerequisites', () => {
    const problems = checkMap(tinyMap([{ id: 'X1-L1', requirement: 'r', lane: 'live' }]), root)
    expect(problems).toContain('adea#1 X1-L1: live row needs the exact command to run')
    expect(problems).toContain('adea#1 X1-L1: live row must list what it needs')
  })

  test('refuses duplicate ids and an unknown prerequisite', () => {
    const problems = checkMap(
      tinyMap([
        { id: 'X1-01', requirement: 'r', lane: 'offline', command: ['true'], requires: ['moon'] },
        { id: 'X1-01', requirement: 'r', lane: 'offline', command: ['true'] },
      ]),
      root
    )
    expect(problems).toContain('adea#1 X1-01: duplicate row id')
    expect(problems).toContain('adea#1 X1-01: unknown prerequisite moon')
  })
})

describe('offline run', () => {
  test('records pass, fail, report and unavailable, runs a shared command once, and never passes a live row', () => {
    const logs = mkdtempSync(join(tmpdir(), 'final-cert-'))
    try {
      const receipt = runOffline({
        root,
        logs,
        probes: { docker: () => false },
        map: tinyMap([
          { id: 'X1-01', requirement: 'r', lane: 'offline', command: ['true'] },
          { id: 'X1-02', requirement: 'r', lane: 'offline', command: ['true'] },
          { id: 'X1-06', requirement: 'r', lane: 'offline', cwd: 'apps', command: ['true'] },
          {
            id: 'X1-03',
            requirement: 'r',
            lane: 'offline',
            command: ['bash', '-c', 'echo boom; exit 3'],
          },
          {
            id: 'X1-04',
            requirement: 'r',
            lane: 'offline',
            passWhen: 'report',
            command: ['bash', '-c', 'exit 2'],
          },
          {
            id: 'X1-05',
            requirement: 'r',
            lane: 'offline',
            requires: ['docker'],
            command: ['true'],
          },
          { id: 'X1-L1', requirement: 'r', lane: 'live', needs: ['a person'], command: 'do it' },
        ]),
      })
      const status = Object.fromEntries(receipt.rows.map((row) => [row.id, row.status]))
      expect(status).toEqual({
        'X1-01': 'passed',
        'X1-02': 'passed',
        'X1-03': 'failed',
        'X1-04': 'reported',
        'X1-05': 'unavailable',
        'X1-06': 'passed',
      })
      // The same argv in another directory is another run.
      expect(receipt.rows.find((row) => row.id === 'X1-06').sameRunAs).toBeUndefined()
      expect(receipt.rows.find((row) => row.id === 'X1-02').sameRunAs).toBe('X1-01')
      expect(receipt.rows.find((row) => row.id === 'X1-03').tail).toContain('boom')
      expect(receipt.live).toEqual([
        {
          gate: 'adea#1',
          id: 'X1-L1',
          status: 'live-only',
          needs: ['a person'],
          command: 'do it',
        },
      ])
      expect(receipt.offlinePassed).toBe(false)
    } finally {
      rmSync(logs, { recursive: true, force: true })
    }
  })

  test('a test command that ran no test is not a pass', () => {
    const receipt = runOffline({
      root,
      map: tinyMap([
        {
          id: 'X1-01',
          requirement: 'r',
          lane: 'offline',
          command: ['bash', '-c', 'echo "128 files were searched [2.00ms]"; exit 0'],
        },
      ]),
    })
    expect(receipt.rows[0].status).toBe('failed')
    expect(receipt.offlinePassed).toBe(false)
  })

  test('an unavailable prerequisite alone keeps the lane from passing', () => {
    const receipt = runOffline({
      root,
      probes: { docker: () => false },
      map: tinyMap([
        { id: 'X1-01', requirement: 'r', lane: 'offline', command: ['true'] },
        { id: 'X1-02', requirement: 'r', lane: 'offline', requires: ['docker'], command: ['true'] },
      ]),
    })
    expect(receipt.offlinePassed).toBe(false)
  })
})
