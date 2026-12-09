#!/usr/bin/env bun
// Final certification gates: one evidence map, one offline lane, one list of
// live-only steps.
//
// The map (docs/evidence/final-certification-gates.v1.json) names, for each
// final gate issue, every requirement row and whether it can run offline or
// only in the live run. This runner:
//
//   check                 validates the map: unique ids, offline commands that
//                         point at files and package scripts that exist, live
//                         rows with an exact command and their prerequisites,
//                         and no retired architecture named as current scope.
//   run  [--gate <issue>] [--out <receipt.json>] [--logs <dir>]
//                         runs every offline row once (a command shared by
//                         several rows runs once), records exit code, time and
//                         an output tail per row, and lists the live rows. A
//                         row whose prerequisite is missing is `unavailable`,
//                         never passed. Exit 0 only when every offline row
//                         that ran passed and none was unavailable.
//   live [--gate <issue>] prints the live-only rows with their commands.
//
// A live row is never reported as passed by this runner: it has no evidence
// until someone runs it. `passWhen: "report"` rows (audit probes whose exit
// code reports findings) are recorded as `reported` with their summary line.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAP_SCHEMA = 'adea.final-certification-gates.v1'
const RECEIPT_SCHEMA = 'adea.final-certification-receipt.v1'
const DEFAULT_MAP = 'docs/evidence/final-certification-gates.v1.json'
const ROW_ID = /^[A-Z0-9]+-(\d{2}|L\d+)$/

// Retired architecture that must not be named as current scope. The map's
// `staleScope` table and its `was` column are where these words belong.
const RETIRED_TERMS = Object.freeze([
  /\bAgent HQ\b/i,
  /\bself-hosted\b/i,
  /\bRuntime Gateway\b/i,
  /\bRestate\b/,
  /\bNeon\b/,
  /\bHosted Server\b/i,
  /\bCompose `?(simple|server)`?/i,
])

/** Probes for row prerequisites. Each returns true when the prerequisite is present. */
const PREREQUISITES = Object.freeze({
  docker: () => spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 20_000 }).status === 0,
  // A Control Plane checkout for the cross-repository rows, named by
  // CONTROL_PLANE_DIR (installed and built).
  'control-plane-checkout': () =>
    typeof process.env.CONTROL_PLANE_DIR === 'string' &&
    existsSync(join(process.env.CONTROL_PLANE_DIR, 'node_modules')),
  'github-api': () =>
    spawnSync('gh', ['api', 'rate_limit', '--jq', '.rate.remaining'], {
      stdio: 'ignore',
      timeout: 20_000,
    }).status === 0,
})

export function loadMap(root, mapPath = DEFAULT_MAP) {
  return JSON.parse(readFileSync(resolve(root, mapPath), 'utf8'))
}

function packageScripts(directory) {
  const manifest = join(directory, 'package.json')
  if (!existsSync(manifest)) return {}
  return JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {}
}

/** Paths a command names: test files, scripts and documents it reads. */
function namedPaths(command) {
  const words = command
    .flatMap((word) => word.split(/\s+/))
    .map((word) => word.replace(/^\.\//, ''))
  return words.filter(
    (word) => /^(tests|test|scripts|packages|apps|docs|e2e)\//.test(word) && !word.includes('*')
  )
}

/** `bun run <script>` uses in a command, including inside `bash -c`. */
function namedScripts(command) {
  const text = command.join(' ')
  const names = []
  for (const match of text.matchAll(/\bbun run (?!--)([A-Za-z0-9:_-]+)/g)) names.push(match[1])
  return names
}

/**
 * Validate the map. Returns a list of problems; empty means valid.
 * @param {object} map
 * @param {string} root
 */
export function checkMap(map, root) {
  const problems = []
  if (map?.schema !== MAP_SCHEMA) problems.push(`schema must be ${MAP_SCHEMA}`)
  if (!Array.isArray(map?.gates) || map.gates.length === 0) problems.push('no gates')
  const seen = new Set()
  for (const gate of map?.gates ?? []) {
    for (const field of ['issue', 'milestone', 'title', 'scope']) {
      if (typeof gate[field] !== 'string' || gate[field].length === 0) {
        problems.push(`${gate.issue ?? '?'}: missing ${field}`)
      }
    }
    for (const field of ['title', 'scope']) {
      for (const term of RETIRED_TERMS) {
        if (term.test(gate[field] ?? ''))
          problems.push(`${gate.issue}: ${field} names retired ${term}`)
      }
    }
    if (!Array.isArray(gate.rows) || gate.rows.length === 0) problems.push(`${gate.issue}: no rows`)
    for (const row of gate.rows ?? []) {
      const where = `${gate.issue} ${row.id}`
      if (!ROW_ID.test(row.id ?? '')) problems.push(`${where}: bad row id`)
      if (seen.has(row.id)) problems.push(`${where}: duplicate row id`)
      seen.add(row.id)
      if (typeof row.requirement !== 'string' || row.requirement.length === 0) {
        problems.push(`${where}: missing requirement`)
      }
      for (const term of RETIRED_TERMS) {
        if (term.test(row.requirement ?? ''))
          problems.push(`${where}: requirement names retired ${term}`)
      }
      if (row.lane === 'offline') {
        if (row.id.includes('-L')) problems.push(`${where}: offline row uses a live id`)
        if (!Array.isArray(row.command) || row.command.length === 0) {
          problems.push(`${where}: offline command must be an argv array`)
          continue
        }
        // A row may run from a package directory (`cwd`, relative to the
        // root); its paths and package scripts are checked there. A
        // cross-repository row runs inside CONTROL_PLANE_DIR, so its paths are
        // checked in that checkout, and only when one is named: resolving
        // them against this repository would pass on a same-named adea file.
        const crossRepository = (row.requires ?? []).includes('control-plane-checkout')
        if (crossRepository) {
          const checkout = process.env.CONTROL_PLANE_DIR
          if (typeof checkout === 'string' && existsSync(checkout)) {
            for (const path of namedPaths(row.command)) {
              if (!existsSync(join(checkout, path)))
                problems.push(`${where}: ${path} does not exist in CONTROL_PLANE_DIR`)
            }
          }
          continue
        }
        const directory = join(root, row.cwd ?? '.')
        if (row.cwd !== undefined && !existsSync(directory)) {
          problems.push(`${where}: cwd ${row.cwd} does not exist`)
        }
        const scripts = packageScripts(directory)
        for (const path of namedPaths(row.command)) {
          if (!existsSync(join(directory, path))) problems.push(`${where}: ${path} does not exist`)
        }
        for (const name of namedScripts(row.command)) {
          if (!(name in scripts)) problems.push(`${where}: package script ${name} does not exist`)
        }
        for (const need of row.requires ?? []) {
          if (!(need in PREREQUISITES)) problems.push(`${where}: unknown prerequisite ${need}`)
        }
        if (row.passWhen !== undefined && row.passWhen !== 'report') {
          problems.push(`${where}: passWhen must be "report" when present`)
        }
      } else if (row.lane === 'live') {
        if (!row.id.includes('-L')) problems.push(`${where}: live row must use an -L id`)
        if (typeof row.command !== 'string' || row.command.length === 0) {
          problems.push(`${where}: live row needs the exact command to run`)
        }
        if (!Array.isArray(row.needs) || row.needs.length === 0) {
          problems.push(`${where}: live row must list what it needs`)
        }
      } else {
        problems.push(`${where}: lane must be offline or live`)
      }
    }
  }
  return problems
}

function selectGates(map, gate) {
  if (gate === undefined) return map.gates
  const selected = map.gates.filter(
    (entry) => entry.issue === gate || entry.issue.endsWith(`#${gate}`)
  )
  if (selected.length === 0) throw new Error(`unknown gate ${gate}`)
  return selected
}

function tail(text, lines = 25) {
  return text.split('\n').slice(-lines).join('\n')
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : undefined
}

/**
 * Run the offline rows and return the receipt.
 * @param {{ root: string, map: object, gate?: string, logs?: string, probes?: object, timeoutMs?: number }} options
 */
export function runOffline({
  root,
  map,
  gate,
  logs,
  probes = PREREQUISITES,
  timeoutMs = 3_600_000,
}) {
  const gates = selectGates(map, gate)
  const byCommand = new Map()
  const rows = []
  const available = new Map()
  if (logs !== undefined) mkdirSync(logs, { recursive: true })
  for (const entry of gates) {
    for (const row of entry.rows) {
      if (row.lane !== 'offline') continue
      const missing = (row.requires ?? []).filter((need) => {
        if (!available.has(need)) available.set(need, probes[need]?.() === true)
        return !available.get(need)
      })
      if (missing.length > 0) {
        rows.push({ gate: entry.issue, id: row.id, status: 'unavailable', missing })
        continue
      }
      const key = JSON.stringify([row.cwd ?? '.', row.command])
      let outcome = byCommand.get(key)
      if (outcome === undefined) {
        const started = Date.now()
        const result = spawnSync(row.command[0], row.command.slice(1), {
          cwd: join(root, row.cwd ?? '.'),
          encoding: 'utf8',
          maxBuffer: 256 * 1024 * 1024,
          timeout: timeoutMs,
          env: { ...process.env, CI: process.env.CI ?? 'true' },
        })
        const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
        outcome = {
          exitCode: result.status,
          signal: result.signal ?? undefined,
          timedOut: result.error?.code === 'ETIMEDOUT',
          durationMs: Date.now() - started,
          tail: tail(output),
          // `bun test` with a path it does not treat as a test file searches,
          // finds nothing and can still exit 0. A run that executed no test
          // is not a pass.
          noTests: /files were searched|\bRan 0 tests\b/.test(output),
          firstRow: row.id,
        }
        if (logs !== undefined) {
          const log = join(logs, `${row.id}.log`)
          writeFileSync(log, output)
          outcome.log = log
        }
        byCommand.set(key, outcome)
      }
      const status =
        row.passWhen === 'report'
          ? outcome.signal || outcome.timedOut || outcome.exitCode === 1
            ? 'failed'
            : 'reported'
          : outcome.exitCode === 0 && !outcome.noTests
            ? 'passed'
            : outcome.timedOut
              ? 'timeout'
              : 'failed'
      rows.push({
        gate: entry.issue,
        id: row.id,
        status,
        command: row.command,
        ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        ...(outcome.firstRow === row.id ? {} : { sameRunAs: outcome.firstRow }),
        ...(outcome.log === undefined ? {} : { log: outcome.log }),
        ...(status === 'passed' ? {} : { tail: outcome.tail }),
      })
    }
  }
  const live = gates.flatMap((entry) =>
    entry.rows
      .filter((row) => row.lane === 'live')
      .map((row) => ({
        gate: entry.issue,
        id: row.id,
        status: 'live-only',
        needs: row.needs,
        command: row.command,
      }))
  )
  const counts = {}
  for (const row of [...rows, ...live]) counts[row.status] = (counts[row.status] ?? 0) + 1
  return {
    schema: RECEIPT_SCHEMA,
    head: git(root, ['rev-parse', 'HEAD']),
    dirty: (git(root, ['status', '--porcelain', '--untracked-files=no']) ?? '') !== '',
    finishedAt: new Date().toISOString(),
    tools: { bun: process.versions.bun, node: process.versions.node, platform: process.platform },
    counts,
    offlinePassed: rows.every((row) => row.status === 'passed' || row.status === 'reported'),
    rows,
    live,
  }
}

function argument(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

/** The command line, over a repository root and the two output streams. */
export function main(
  args,
  {
    root = resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    stdout = process.stdout,
    stderr = process.stderr,
  } = {}
) {
  const command = args[0]
  const map = loadMap(root, argument(args, '--map'))
  const problems = checkMap(map, root)
  if (command === 'check' || problems.length > 0) {
    for (const problem of problems) stderr.write(`map: ${problem}\n`)
    if (problems.length > 0) return 1
    const rows = map.gates.flatMap((gate) => gate.rows)
    stdout.write(
      `final-certification-gates: ${map.gates.length} gates, ${rows.filter((row) => row.lane === 'offline').length} offline rows, ${rows.filter((row) => row.lane === 'live').length} live-only rows\n`
    )
    return 0
  }
  const gate = argument(args, '--gate')
  if (command === 'live') {
    for (const entry of selectGates(map, gate)) {
      for (const row of entry.rows.filter((candidate) => candidate.lane === 'live')) {
        stdout.write(
          `${entry.issue} ${row.id}: ${row.requirement}\n  needs: ${row.needs.join('; ')}\n  run:   ${row.command}\n\n`
        )
      }
    }
    return 0
  }
  if (command === 'run') {
    const out = argument(args, '--out')
    const receipt = runOffline({ root, map, gate, logs: argument(args, '--logs') })
    for (const row of receipt.rows) {
      stdout.write(
        `${row.gate.padEnd(18)} ${row.id.padEnd(10)} ${row.status}${row.durationMs === undefined ? '' : ` (${Math.round(row.durationMs / 1000)}s)`}\n`
      )
    }
    stdout.write(
      `live-only rows: ${receipt.live.length} (bun scripts/evidence/final-certification-gates.mjs live)\n`
    )
    stdout.write(`counts: ${JSON.stringify(receipt.counts)}\n`)
    if (out !== undefined) writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`)
    return receipt.offlinePassed ? 0 : 1
  }
  stderr.write(
    'usage: final-certification-gates.mjs check | run [--gate <issue>] [--out <file>] [--logs <dir>] | live [--gate <issue>]\n'
  )
  return 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
