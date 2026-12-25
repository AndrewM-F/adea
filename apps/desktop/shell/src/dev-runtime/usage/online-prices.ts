// Online prices for the Usage app: the public model catalog at models.dev (MIT, the list OpenCode
// prices from), fetched at most once a day and saved under the data folder. It prices only the
// models ccusage's bundled list does not know, from the per-model token counts a scan already has,
// so turning online prices on never rescans a transcript. Only the catalog is downloaded; no usage
// leaves the machine.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type {
  UsageAgentRow,
  UsageModelBreakdown,
  UsageReportRow,
  UsageTokenCounts,
} from '../../../../../../packages/types/src/dev-runtime'

const MODELS_DEV_URL = 'https://models.dev/api.json'
const CATALOG_MAX_AGE_MS = 24 * 60 * 60_000
const FETCH_TIMEOUT_MS = 15_000
/** After a failed download, reports go on without it for this long instead of each waiting again. */
const RETRY_AFTER_MS = 60_000
const CATALOG_CAP_BYTES = 16 * 1024 * 1024

/** USD per million tokens. */
type ModelPrice = Readonly<{
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}>

export type PriceLookup = (model: string) => ModelPrice | undefined

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const rate = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

/**
 * A model id as transcripts and catalogs both spell it: no provider, date or context suffix, and no
 * agent in front, which ccusage adds to Pi's models (`[pi] minimax-m4`).
 */
export function normalizeModel(model: string): string {
  return model
    .toLowerCase()
    .trim()
    .replace(/^\[[^\]]*\]\s*/, '')
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^.*\//, '')
    .replace(/[-@](\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/:.*$/, '')
}

/**
 * models.dev's entries for the companies that make the models. Hundreds of resellers list the same
 * model names at their own prices, so the maker's price wins; Alibaba and Mistral also resell the
 * others' models, so they come last.
 */
const MAKERS = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'moonshotai',
  'zai',
  'xiaomi',
  'minimax',
  'mistral',
  'alibaba',
]

/**
 * Builds the lookup from models.dev's `api.json` (providers → models → cost per 1M tokens). Many
 * providers resell one model; `canonical_model_id` (`google/gemini-…`) names its maker, whose own
 * price wins. Without it, or when the maker sells no API, a
 * known maker's price wins, then the first one listed.
 */
export function catalogPrices(catalog: unknown): PriceLookup {
  const prices = new Map<string, ModelPrice>()
  const fromMaker = new Set<string>()
  if (isObject(catalog))
    for (const [providerId, provider] of [
      ...MAKERS.map((id) => [id, catalog[id]] as const),
      ...Object.entries(catalog),
    ]) {
      if (!isObject(provider) || !isObject(provider.models)) continue
      for (const [id, model] of Object.entries(provider.models)) {
        if (!isObject(model) || !isObject(model.cost)) continue
        const input = rate(model.cost.input)
        const output = rate(model.cost.output)
        if (input === undefined || output === undefined || input + output === 0) continue
        const price = {
          input,
          output,
          cacheRead: rate(model.cost.cache_read) ?? input,
          cacheWrite: rate(model.cost.cache_write) ?? input,
        }
        const maker = String(model.canonical_model_id ?? '').startsWith(`${providerId}/`)
        for (const key of new Set([normalizeModel(id), normalizeModel(String(model.id ?? id))])) {
          if (prices.has(key) && (!maker || fromMaker.has(key))) continue
          prices.set(key, price)
          if (maker) fromMaker.add(key)
        }
      }
    }
  return (model) => prices.get(normalizeModel(model))
}

/** Micro-dollars for one model's tokens at a price (USD per 1M tokens = micro-dollars a token). */
function costMicros(counts: UsageTokenCounts, price: ModelPrice): bigint {
  const part = (tokens: string, perMillion: number) => Number(tokens) * perMillion
  return BigInt(
    Math.round(
      part(counts.inputTokens, price.input) +
        part(counts.outputTokens, price.output) +
        part(counts.cacheReadTokens, price.cacheRead) +
        part(counts.cacheCreationTokens, price.cacheWrite)
    )
  )
}

/**
 * Prices the `unpriced` models in a row, adding their cost to the agent and the row. Returns the
 * row unchanged when nothing new was priced.
 */
export function priceRow(
  row: UsageReportRow,
  unpriced: ReadonlySet<string>,
  lookup: PriceLookup
): { row: UsageReportRow; added: bigint } {
  let rowAdded = 0n
  const agents = row.agents.map((agent): UsageAgentRow => {
    let agentAdded = 0n
    const models = agent.models.map((model): UsageModelBreakdown => {
      if (!unpriced.has(model.model) || model.costMicros !== '0') return model
      const price = lookup(model.model)
      if (!price) return model
      const added = costMicros(model, price)
      agentAdded += added
      return { ...model, costMicros: added.toString() }
    })
    if (agentAdded === 0n) return agent
    rowAdded += agentAdded
    return {
      ...agent,
      models,
      costMicros: (BigInt(agent.costMicros) + agentAdded).toString(),
    }
  })
  if (rowAdded === 0n) return { row, added: 0n }
  return {
    row: {
      ...row,
      agents,
      costMicros: (BigInt(row.costMicros) + rowAdded).toString(),
    },
    added: rowAdded,
  }
}

export type OnlinePrices = Readonly<{
  lookup(): Promise<PriceLookup | undefined>
}>

export type OnlinePricesInput = Readonly<{
  /** `<data>/usage/models-dev.json`. */
  cachePath: string
  fetch?: (url: string, signal: AbortSignal) => Promise<string>
  now?: () => number
  /** Non-essential traffic is off (../../network-policy.ts): only a catalog already saved is used. */
  offline?: boolean
}>

const defaultFetch = async (url: string, signal: AbortSignal) => {
  const response = await fetch(url, {
    signal,
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`models.dev answered ${response.status}`)
  const text = await response.text()
  if (text.length > CATALOG_CAP_BYTES) throw new Error('models.dev catalog is too large')
  return text
}

/** The daily catalog, shared by concurrent reports; a failed download keeps the last saved one. */
export function createOnlinePrices(input: OnlinePricesInput): OnlinePrices {
  const fetchText = input.fetch ?? defaultFetch
  const now = input.now ?? Date.now
  let memo: { lookup: PriceLookup; at: number } | undefined
  let pending: Promise<PriceLookup | undefined> | undefined
  let failedAt: number | undefined

  const fromDisk = (): { lookup: PriceLookup; at: number } | undefined => {
    try {
      const at = statSync(input.cachePath).mtimeMs
      return {
        lookup: catalogPrices(JSON.parse(readFileSync(input.cachePath, 'utf8'))),
        at,
      }
    } catch {
      return undefined
    }
  }

  async function download(): Promise<PriceLookup | undefined> {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS)
    try {
      const text = await fetchText(MODELS_DEV_URL, abort.signal)
      const lookup = catalogPrices(JSON.parse(text))
      try {
        mkdirSync(dirname(input.cachePath), { recursive: true, mode: 0o700 })
        writeFileSync(input.cachePath, text, { mode: 0o600 })
      } catch {
        // Unsaved, the catalog is fetched again tomorrow; today's lookup still works.
      }
      memo = { lookup, at: now() }
      failedAt = undefined
      return lookup
    } catch {
      failedAt = now()
      return memo?.lookup
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async lookup() {
      memo ??= fromDisk()
      if (memo && now() - memo.at < CATALOG_MAX_AGE_MS) return memo.lookup
      if (input.offline) return memo?.lookup
      if (failedAt !== undefined && now() - failedAt < RETRY_AFTER_MS) return memo?.lookup
      pending ??= download().finally(() => {
        pending = undefined
      })
      return pending
    },
  }
}
