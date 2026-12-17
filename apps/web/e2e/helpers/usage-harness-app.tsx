// The production UsageApp over a deterministic runtime: `dev.usage.*` answered from in-memory
// sample reports (made-up numbers in ccusage's real shape). The query picks a scenario:
//   ?scenario=off      Usage not turned on yet (the consent card)
//   ?scenario=offline  turning on fails to download, then succeeds on retry
//   ?scenario=empty    turned on, but no agent transcripts on this machine
//   (none)             turned on with two weeks of sample usage
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import './harness.css'
import type {
  DevCommand,
  DevReply,
  Scope,
  UsageAppState,
  UsageReport,
  UsageTokenCounts,
} from '@adea-ai/types/dev-runtime'
import { render } from '@solidjs/web'

import { UsageApp } from '../../../../packages/dev-view/src/usage-app/app'
import type { DevRuntimeService } from '../../../../packages/dev-view/src/platform'

const scenario = new URLSearchParams(location.search).get('scenario') ?? 'ready'
const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const now = new Date(2026, 10, 10, 9, 30)
let enabled = scenario !== 'off' && scenario !== 'offline'
let enableAttempts = 0
const commands: { operation: string; body: Record<string, unknown> }[] = []

const counts = (tokens: number, cost: number): UsageTokenCounts => ({
  inputTokens: String(Math.round(tokens * 0.02)),
  outputTokens: String(Math.round(tokens * 0.01)),
  cacheCreationTokens: '0',
  cacheReadTokens: String(Math.round(tokens * 0.97)),
  totalTokens: String(tokens),
  costMicros: String(Math.round(cost * 1_000_000)),
})

const SAMPLE: [string, number, number][] = [
  ['claude', 160_000_000, 50],
  ['codex', 140_000_000, 20],
  ['pi', 40_000_000, 4],
]

const pad = (value: number) => String(value).padStart(2, '0')

function day(offset: number): string {
  const date = new Date(now)
  date.setDate(date.getDate() - offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function report(
  granularity: UsageReport['granularity'],
  since: string,
  until: string
): UsageReport {
  const empty = scenario === 'empty'
  const rows = empty
    ? []
    : Array.from({ length: 14 }, (_, index) => {
        const offset = 13 - index
        const scale = 0.4 + ((index * 7) % 10) / 10
        const agents = SAMPLE.map(([agent, tokens, cost]) => ({
          agent,
          ...counts(Math.round(tokens * scale), cost * scale),
          models: [
            { model: `${agent}-model`, ...counts(Math.round(tokens * scale), cost * scale) },
          ],
        }))
        const total = agents.reduce((sum, agent) => sum + Number(agent.totalTokens), 0)
        const cost = agents.reduce((sum, agent) => sum + Number(agent.costMicros), 0) / 1_000_000
        return { period: day(offset), ...counts(total, cost), agents }
      })
  // Months group the days, as the host does: two weeks span one or two months, a few bars only.
  const monthly =
    granularity === 'monthly'
      ? [...new Set(rows.map((row) => row.period.slice(0, 7)))].map((period) => {
          const days = rows.filter((row) => row.period.startsWith(period))
          const agents = SAMPLE.map(([agent]) => {
            const parts = days.flatMap((row) => row.agents.filter((item) => item.agent === agent))
            const tokens = parts.reduce((sum, item) => sum + Number(item.totalTokens), 0)
            const cost = parts.reduce((sum, item) => sum + Number(item.costMicros), 0) / 1_000_000
            return {
              agent,
              ...counts(tokens, cost),
              models: [{ model: `${agent}-model`, ...counts(tokens, cost) }],
            }
          })
          const tokens = agents.reduce((sum, agent) => sum + Number(agent.totalTokens), 0)
          const cost = agents.reduce((sum, agent) => sum + Number(agent.costMicros), 0) / 1_000_000
          return { period, ...counts(tokens, cost), agents }
        })
      : undefined
  const totalTokens = rows.reduce((sum, row) => sum + Number(row.totalTokens), 0)
  const totalCost = rows.reduce((sum, row) => sum + Number(row.costMicros), 0) / 1_000_000
  const sessionRows =
    granularity === 'session'
      ? rows.slice(-3).map((row, index) => ({
          ...row,
          period: `session-${index}`,
          lastActivity: new Date(now.getTime() - index * 3_600_000).toISOString(),
          agents: row.agents.slice(index, index + 1),
        }))
      : undefined
  return {
    granularity,
    basis: 'local_transcript_estimate',
    engine: { name: 'ccusage', version: '20.0.48' },
    generatedAt: new Date(now.getTime() - 120_000).toISOString(),
    timezone: 'Europe/London',
    offlinePrices: true,
    since,
    until,
    agents: empty ? [] : SAMPLE.map(([agent]) => agent),
    rows: granularity === 'blocks' ? [] : (sessionRows ?? monthly ?? rows),
    omittedRows: 0,
    totals: counts(totalTokens, totalCost),
    unpricedModels: empty ? [] : ['example-free-model'],
    ...(granularity === 'blocks'
      ? {
          blocks: [
            {
              id: 'block-1',
              startTime: new Date(now.getTime() - 3_600_000).toISOString(),
              endTime: new Date(now.getTime() + 4 * 3_600_000).toISOString(),
              active: true,
              gap: false,
              totalTokens: '9300000',
              costMicros: '3730000',
              models: ['claude-model'],
              burnRateCostMicrosPerHour: '2650000',
              projection: {
                costMicros: '13240000',
                totalTokens: '33000000',
                remainingMinutes: 240,
              },
            },
          ],
        }
      : {}),
  }
}

const state = (): UsageAppState => ({
  enabled,
  engine: { name: 'ccusage', version: '20.0.48', state: enabled ? 'ready' : 'missing' },
  sources: ['~/.claude/projects', '~/.codex/sessions', '~/.pi/agent/sessions'],
})

function ok(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt: now.toISOString(),
  } as DevReply
}

function fail(command: DevCommand, code: string, message: string): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { code, retryable: true, message },
  } as DevReply
}

async function execute(command: DevCommand): Promise<DevReply> {
  const body = command.body as Record<string, unknown>
  commands.push({ operation: command.operation, body })
  await new Promise((resolve) => setTimeout(resolve, 20))
  if (command.operation === 'dev.usage.status') return ok(command, state())
  if (command.operation === 'dev.usage.setEnabled') {
    if (body.enabled === true && scenario === 'offline' && enableAttempts++ === 0)
      return fail(command, 'unavailable', 'ccusage_install_failed: could not be downloaded')
    enabled = body.enabled === true
    return ok(command, state())
  }
  if (command.operation === 'dev.usage.report')
    return enabled
      ? ok(
          command,
          report(
            body.granularity as UsageReport['granularity'],
            String(body.since),
            String(body.until)
          )
        )
      : fail(command, 'capability_unavailable', 'Usage is off')
  return fail(command, 'unsupported_capability', `no handler for ${command.operation}`)
}

const runtime = {
  state: () => ({ status: 'ready' }),
  ready: Promise.resolve(),
  preferenceScope: () => scope,
  execute,
} as unknown as DevRuntimeService

const turnedOff: string[] = []
declare global {
  interface Window {
    usageHarness: { commands(): typeof commands; turnedOff(): number }
  }
}
window.usageHarness = { commands: () => commands, turnedOff: () => turnedOff.length }

const storage = new Map<string, string>()
render(
  () => (
    <>
      <UsageApp
        runtime={runtime}
        now={() => now}
        storage={{
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => void storage.set(key, value),
        }}
        openExternal={() => undefined}
        onTurnedOff={() => turnedOff.push('off')}
      />
      <Toaster />
    </>
  ),
  document.getElementById('harness-root')!
)
