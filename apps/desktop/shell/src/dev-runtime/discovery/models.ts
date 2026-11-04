// The models an installed harness can be launched with, read from the harness itself.
//
// A family declares one source (`HarnessModelSource`): the CLI's own listing, or a curated list for a
// CLI that has none. Reading is best effort and never blocks discovery: a listing that cannot run,
// times out, overflows or does not parse reports no models, and the harness stays launchable on its
// own default. One fixed-argv child of the resolved absolute path, no shell, killed on timeout or
// overflow. Only validated `{ id, displayName }` pairs leave this module; process output never
// reaches a diagnostic, a log or the inventory.
import { spawn } from 'node:child_process'

import { MODEL_EFFORT_CAPABILITY_PREFIX } from '../../../../../../packages/types/src/harness-launch-options'
import { isLaunchableModelId } from '../harness/launch-options'
import type { DiscoveryEnv } from './probe'
import type { HarnessModelSource } from './families'
import type { HarnessCandidate } from './types'

const LISTING_TIMEOUT_MS = 15_000
// Codex's catalog carries each model's instructions and runs near 750 KB.
const LISTING_MAX_BYTES = 4 * 1024 * 1024
/** A device offers a handful of models per harness; this only bounds a runaway listing. */
const MAX_LISTED_MODELS = 500

type ListedModel = HarnessCandidate['models'][number]

/** Runs one listing and returns its stdout and stderr text, or null when it did not complete. */
export type ModelListingRunner = (
  executable: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>
) => Promise<{ stdout: string; stderr: string } | null>

const spawnModelListing: ModelListingRunner = (executable, argv, env) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...argv], { stdio: ['ignore', 'pipe', 'pipe'], env })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    let bytes = 0
    const out: Buffer[] = []
    const err: Buffer[] = []
    const finish = (value: { stdout: string; stderr: string } | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      finish(null)
      child.kill('SIGKILL')
    }, LISTING_TIMEOUT_MS)
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > LISTING_MAX_BYTES) {
        finish(null)
        child.kill('SIGKILL')
        return
      }
      into.push(chunk)
    }
    child.stdout?.on('data', collect(out))
    child.stderr?.on('data', collect(err))
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      if (code !== 0) finish(null)
      else
        finish({
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        })
    })
  })

/** A Codex model's `supported_reasoning_levels` as `effort:<level>` capabilities; junk is dropped. */
function advertisedEffortCapabilities(levels: unknown): string[] {
  if (!Array.isArray(levels)) return []
  const capabilities = new Set<string>()
  for (const entry of levels) {
    const effort = (entry as { effort?: unknown } | null)?.effort
    if (typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(effort))
      capabilities.add(`${MODEL_EFFORT_CAPABILITY_PREFIX}${effort}`)
  }
  return [...capabilities].slice(0, 16)
}

/** Keep valid, unique models in first-seen order, bounded. */
function keepModels(
  models: Iterable<{ id: unknown; displayName: unknown; capabilities?: readonly string[] }>
): ListedModel[] {
  const seen = new Set<string>()
  const kept: ListedModel[] = []
  for (const model of models) {
    if (kept.length >= MAX_LISTED_MODELS) break
    if (typeof model.id !== 'string' || !isLaunchableModelId(model.id) || seen.has(model.id))
      continue
    seen.add(model.id)
    const name = typeof model.displayName === 'string' ? model.displayName.trim() : ''
    kept.push({
      id: model.id,
      displayName: (name || model.id).slice(0, 256),
      capabilities: [...(model.capabilities ?? [])],
    })
  }
  return kept
}

/** `codex debug models`: `{ models: [{ slug, display_name, visibility }] }`; hidden ones are not offered. */
export function parseCodexCatalog(text: string): ListedModel[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  const entries = (value as { models?: unknown } | null)?.models
  if (!Array.isArray(entries)) return []
  return keepModels(
    entries
      .filter(
        (
          entry
        ): entry is {
          slug?: unknown
          display_name?: unknown
          visibility?: unknown
          supported_reasoning_levels?: unknown
        } => typeof entry === 'object' && entry !== null
      )
      .filter((entry) => entry.visibility === 'list')
      .map((entry) => ({
        id: entry.slug,
        displayName: entry.display_name,
        capabilities: advertisedEffortCapabilities(entry.supported_reasoning_levels),
      }))
  )
}

/**
 * `pi --list-models`: a `provider  model  context ...` table. Pi takes `provider/model` for
 * `--model`, so that is the id. Newer builds print the table on stderr, so either stream counts.
 */
export function parsePiTable(text: string): ListedModel[] {
  const lines = text.split(/\r?\n/)
  const header = lines.findIndex((line) => /^provider\s+model(\s|$)/.test(line))
  if (header < 0) return []
  const rows: { id: string; displayName: string }[] = []
  for (const line of lines.slice(header + 1)) {
    const match = /^(\S+)\s+(\S+)/.exec(line)
    if (match) rows.push({ id: `${match[1]}/${match[2]}`, displayName: `${match[1]}/${match[2]}` })
  }
  return keepModels(rows)
}

/**
 * The launchable models for one installed harness. Never throws and never waits past the listing
 * timeout; an unreadable listing is an empty list.
 */
export async function readHarnessModels(options: {
  source: HarnessModelSource | undefined
  executable: string
  env: DiscoveryEnv
  run?: ModelListingRunner
}): Promise<ListedModel[]> {
  const { source } = options
  if (source === undefined) return []
  if (source.kind === 'curated') return keepModels(source.models)
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.env))
    if (value !== undefined) childEnv[key] = value
  Object.assign(childEnv, source.env, { LANG: 'C' })
  try {
    const output = await (options.run ?? spawnModelListing)(
      options.executable,
      source.argv,
      childEnv
    )
    if (output === null) return []
    if (source.format === 'codex-catalog') return parseCodexCatalog(output.stdout)
    const fromStdout = parsePiTable(output.stdout)
    return fromStdout.length > 0 ? fromStdout : parsePiTable(output.stderr)
  } catch {
    return []
  }
}
