import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAP_SCHEMA, checkMap, loadMap, main, runOffline } from './final-certification-gates.ts'
import type {
  CertificationGate,
  CertificationMap,
  CertificationRow,
  OfflineRowResult,
} from './final-certification-gates.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))

const GATES = ['adea#42', 'adea#130', 'adea#536', 'adea#475']

/**
 * A map with one gate, over the rows the checker judges.
 *
 * A row may be incomplete on purpose: these fixtures prove that `checkMap`
 * refuses a malformed document, and the map is read from JSON as one, so the
 * rows are handed over as the document's own rows.
 */
function tinyMap(
  rows: readonly object[],
  extra: Partial<CertificationGate> = {}
): CertificationMap {
  return {
    schema: MAP_SCHEMA,
    gates: [
      {
        issue: 'adea#1',
        milestone: 'M0',
        title: 'Example gate',
        scope: 'Example scope.',
        rows: rows as CertificationRow[],
        ...extra,
      },
    ],
  }
}

/** The receipt row one id names: every row of the map is recorded, so it is there. */
function rowOf(rows: readonly OfflineRowResult[], id: string): OfflineRowResult {
  const row = rows.find((candidate) => candidate.id === id)
  if (!row) throw new Error(`the receipt recorded no ${id} row`)
  return row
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
    const docPath = map.doc
    if (!docPath) throw new Error('the evidence map names no human-readable document')
    const doc = readFileSync(join(root, docPath), 'utf8')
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

  test('checks a cross-repository row in CONTROL_PLANE_DIR, not in this repository', () => {
    // scripts/evidence/final-certification-gates.ts exists here, so resolving the
    // Control Plane row against adea would pass a path the checkout lacks.
    const row = {
      id: 'X1-01',
      requirement: 'r',
      lane: 'offline',
      requires: ['control-plane-checkout'],
      command: [
        'bash',
        '-c',
        'cd "$CONTROL_PLANE_DIR" && bun scripts/evidence/final-certification-gates.ts',
      ],
    }
    const previous = process.env.CONTROL_PLANE_DIR
    const checkout = mkdtempSync(join(tmpdir(), 'cp-checkout-'))
    try {
      delete process.env.CONTROL_PLANE_DIR
      expect(checkMap(tinyMap([row]), root)).toEqual([])
      process.env.CONTROL_PLANE_DIR = checkout
      expect(checkMap(tinyMap([row]), root)).toContain(
        'adea#1 X1-01: scripts/evidence/final-certification-gates.ts does not exist in CONTROL_PLANE_DIR'
      )
    } finally {
      rmSync(checkout, { recursive: true, force: true })
      if (previous === undefined) delete process.env.CONTROL_PLANE_DIR
      else process.env.CONTROL_PLANE_DIR = previous
    }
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
      expect(rowOf(receipt.rows, 'X1-06').sameRunAs).toBeUndefined()
      expect(rowOf(receipt.rows, 'X1-02').sameRunAs).toBe('X1-01')
      expect(rowOf(receipt.rows, 'X1-03').tail).toContain('boom')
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

function capture() {
  const text = { stdout: '', stderr: '' }
  return {
    text,
    io: {
      stdout: { write: (chunk: string) => (text.stdout += chunk) },
      stderr: { write: (chunk: string) => (text.stderr += chunk) },
    },
  }
}
function withMap(map: unknown, run: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'final-gates-cli-'))
  try {
    writeFileSync(join(directory, 'map.json'), JSON.stringify(map))
    run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('command line', () => {
  test('check counts the repository map and live prints every live row with its command', () => {
    const checked = capture()
    expect(main(['check'], { root, ...checked.io })).toBe(0)
    expect(checked.text.stdout).toMatch(/^final-certification-gates: 4 gates, \d+ offline rows/)

    const live = capture()
    expect(main(['live', '--gate', '42'], { root, ...live.io })).toBe(0)
    expect(live.text.stdout).toContain('adea#42 A42-L5:')
    expect(live.text.stdout).toContain('bun scripts/workspace-scene-bench.ts')
    expect(live.text.stdout).not.toContain('adea#130')
    expect(() => main(['live', '--gate', '999'], { root, ...capture().io })).toThrow(
      'unknown gate 999'
    )
  })

  test('an invalid map is refused for every command, and an unknown command prints usage', () => {
    withMap(tinyMap([{ id: 'X1-L1', requirement: 'r', lane: 'live', command: 'x' }]), (dir) => {
      const refused = capture()
      expect(main(['run', '--map', 'map.json'], { root: dir, ...refused.io })).toBe(1)
      expect(refused.text.stderr).toContain('live row must list what it needs')
    })
    const usage = capture()
    expect(main(['nope'], { root, ...usage.io })).toBe(2)
    expect(usage.text.stderr).toContain('usage:')
  })

  test('run prints each row, writes the receipt and fails on a missing prerequisite', () => {
    const map = tinyMap([
      { id: 'X1-01', requirement: 'r', lane: 'offline', command: ['true'] },
      {
        id: 'X1-02',
        requirement: 'r',
        lane: 'offline',
        command: ['true', 'cross-repo'],
        requires: ['control-plane-checkout'],
      },
      { id: 'X1-L1', requirement: 'r', lane: 'live', needs: ['a Mac'], command: 'do it' },
    ])
    const previous = process.env.CONTROL_PLANE_DIR
    delete process.env.CONTROL_PLANE_DIR
    try {
      withMap(map, (dir) => {
        const ran = capture()
        const out = join(dir, 'receipt.json')
        expect(main(['run', '--map', 'map.json', '--out', out], { root: dir, ...ran.io })).toBe(1)
        expect(ran.text.stdout).toContain('X1-01      passed')
        expect(ran.text.stdout).toContain('X1-02      unavailable')
        expect(ran.text.stdout).toContain('live-only rows: 1')
        const receipt = JSON.parse(readFileSync(out, 'utf8'))
        expect(receipt.counts).toEqual({ passed: 1, unavailable: 1, 'live-only': 1 })
        expect(receipt.offlinePassed).toBe(false)
      })
    } finally {
      if (previous !== undefined) process.env.CONTROL_PLANE_DIR = previous
    }
  })
})
