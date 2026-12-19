// The models an installed harness can be launched with, read from the harness itself.
//
// A family declares one source (`HarnessModelSource`): the CLI's own listing, the models an ACP
// harness's new session offers, or a curated list for a CLI that has none. Reading is best effort and never blocks discovery: a listing that cannot run,
// times out, overflows or does not parse reports no models, and the harness stays launchable on its
// own default. One fixed-argv child of the resolved absolute path, no shell, killed on timeout or
// overflow. Only validated `{ id, displayName }` pairs leave this module; process output never
// reaches a diagnostic, a log or the inventory.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MODEL_EFFORT_CAPABILITY_PREFIX } from '../../../../../../packages/types/src/harness-launch-options'
import { isLaunchableModelId } from '../harness/launch-options'
import type { DiscoveryEnv } from './probe'
import type { HarnessModelSource } from './families'
import type { HarnessCandidate } from './types'
import { withTelemetryOptOut } from '../../telemetry-opt-out'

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
      child = spawn(executable, [...argv], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: withTelemetryOptOut(env),
      })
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
 * `opencode models`: one `provider/model` per line, which is what `--model` takes. Anything else on
 * a line (a banner, a log line) is not a model and is skipped.
 */
export function parseModelLines(text: string): ListedModel[] {
  const rows: { id: string; displayName: string }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^[A-Za-z0-9][\w.-]*\/\S+$/.test(line)) rows.push({ id: line, displayName: line })
  }
  return keepModels(rows)
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The models an ACP `session/new` answer offers: the session's `model` config option (its values,
 * flattened when grouped), else the older `models.availableModels`. Junk entries are dropped.
 */
export function parseAcpSessionModels(result: unknown): ListedModel[] {
  if (!isObject(result)) return []
  const rows: { id: unknown; displayName: unknown }[] = []
  const options = result['configOptions']
  if (Array.isArray(options)) {
    const model = options.find((option) => isObject(option) && option['category'] === 'model')
    const values = isObject(model) ? model['options'] : undefined
    if (Array.isArray(values))
      for (const entry of values) {
        if (!isObject(entry)) continue
        const grouped = entry['options']
        for (const value of Array.isArray(grouped) ? grouped : [entry])
          if (isObject(value)) rows.push({ id: value['value'], displayName: value['name'] })
      }
  }
  if (rows.length === 0) {
    const models = result['models']
    const available = isObject(models) ? models['availableModels'] : undefined
    if (Array.isArray(available))
      for (const entry of available)
        if (isObject(entry)) rows.push({ id: entry['modelId'], displayName: entry['name'] })
  }
  return keepModels(rows)
}

/**
 * Opens one ACP session to read the models it offers, then stops the harness: `initialize`, then
 * `session/new` in an empty scratch folder (so the harness reads no project), and the answer.
 * Returns the `session/new` result, or null when the handshake does not complete in time.
 */
export type AcpModelProbe = (
  executable: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>
) => Promise<unknown>

const spawnAcpModelProbe: AcpModelProbe = (executable, argv, env) =>
  new Promise((resolve) => {
    let cwd: string
    try {
      cwd = mkdtempSync(join(tmpdir(), 'adea-acp-models-'))
    } catch {
      resolve(null)
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...argv], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: withTelemetryOptOut(env),
        cwd,
      })
    } catch {
      rmSync(cwd, { recursive: true, force: true })
      resolve(null)
      return
    }
    let settled = false
    let bytes = 0
    let buffer = ''
    const finish = (value: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
      rmSync(cwd, { recursive: true, force: true })
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), LISTING_TIMEOUT_MS)
    const send = (message: Json) => {
      try {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      } catch {
        finish(null)
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > LISTING_MAX_BYTES) return finish(null)
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        let message: unknown
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (!isObject(message)) continue
        if (message['id'] === 1) {
          if (message['error'] !== undefined) return finish(null)
          send({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
        } else if (message['id'] === 2) {
          return finish(message['error'] === undefined ? (message['result'] ?? null) : null)
        } else if (typeof message['method'] === 'string' && message['id'] !== undefined) {
          // A request from the harness (a permission, a file read) is refused: nothing runs here.
          send({ id: message['id'], error: { code: -32601, message: 'not supported' } })
        }
      }
    })
    child.stdin?.on('error', () => finish(null))
    child.on('error', () => finish(null))
    child.on('close', () => finish(null))
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  })

/**
 * An ACP harness's models, read once per installation and profile while the app runs: opening a
 * session starts the harness, so a rescan does not start it again (adea#449). The listing is a
 * hint, never a launch gate (placement, sign-in and sandbox checks are made at launch, uncached),
 * so it is safe to reuse. The key is this host's executable, its version and the environment it
 * runs under (a profile's config home or account), so another version or profile reads afresh. A
 * sign-in, an install or a refresh the person asks for drops it (`forgetAcpModelListings`). A
 * probe that failed is retried after a while.
 */
const ACP_RETRY_MS = 10 * 60_000
const acpModelCache = new Map<
  string,
  { executable: string; models: ListedModel[]; at: number; ok: boolean }
>()

/** Drops cached ACP listings: every one, or those of one executable. */
export function forgetAcpModelListings(executable?: string): void {
  if (executable === undefined) {
    acpModelCache.clear()
    return
  }
  for (const [key, entry] of acpModelCache)
    if (entry.executable === executable) acpModelCache.delete(key)
}

function acpModelKey(
  executable: string,
  version: string | undefined,
  argv: readonly string[],
  env: Readonly<Record<string, string>>
): string {
  // Digested: the key is compared, never shown, and must not hold an environment value itself.
  const profile = createHash('sha256')
    .update(
      JSON.stringify(Object.entries(env).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    )
    .digest('hex')
  return JSON.stringify([executable, version ?? '', argv, profile])
}

async function readAcpModels(
  executable: string,
  version: string | undefined,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  probe: AcpModelProbe,
  now: number
): Promise<ListedModel[]> {
  const key = acpModelKey(executable, version, argv, env)
  const cached = acpModelCache.get(key)
  if (cached && (cached.ok || now - cached.at < ACP_RETRY_MS)) return cached.models
  let result: unknown = null
  try {
    result = await probe(executable, argv, env)
  } catch {
    result = null
  }
  const models = parseAcpSessionModels(result)
  acpModelCache.set(key, { executable, models, at: now, ok: result !== null })
  return models
}

/**
 * The launchable models for one installed harness. Never throws and never waits past the listing
 * timeout; an unreadable listing is an empty list.
 */
export async function readHarnessModels(options: {
  source: HarnessModelSource | undefined
  executable: string
  /** The version the probe just read; part of the cached listing's key. */
  version?: string
  env: DiscoveryEnv
  run?: ModelListingRunner
  /** Opens the ACP session an `acp` source reads; tests inject a stub. */
  acpProbe?: AcpModelProbe
  now?: () => number
}): Promise<ListedModel[]> {
  const { source } = options
  if (source === undefined) return []
  if (source.kind === 'curated') return keepModels(source.models)
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.env))
    if (value !== undefined) childEnv[key] = value
  if (source.kind === 'acp')
    return readAcpModels(
      options.executable,
      options.version,
      source.argv,
      { ...childEnv, ...source.env, LANG: 'C' },
      options.acpProbe ?? spawnAcpModelProbe,
      (options.now ?? Date.now)()
    )
  Object.assign(childEnv, source.env, { LANG: 'C' })
  try {
    const output = await (options.run ?? spawnModelListing)(
      options.executable,
      source.argv,
      childEnv
    )
    if (output === null) return []
    if (source.format === 'codex-catalog') return parseCodexCatalog(output.stdout)
    if (source.format === 'lines') return parseModelLines(output.stdout)
    const fromStdout = parsePiTable(output.stdout)
    return fromStdout.length > 0 ? fromStdout : parsePiTable(output.stderr)
  } catch {
    return []
  }
}
