import { afterAll, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { AgentResults } = await import('../../src/agent-results')
const model = await import('../../src/agent-results-model')
type Port = import('../../src/agent-results').AgentResultsPort

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const CHANNEL = 'channel-fixture'
const OCTY = { id: 'agent-fixture', name: 'Fixture' }
let dispose: (() => void) | undefined
let ids = 0
const artifact = (overrides: Partial<ArtifactSummary>): ArtifactSummary => {
  const id = `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
  return {
    agentId: OCTY.id,
    availability: 'available',
    checksumSha256: 'a'.repeat(64),
    createdAt: '2026-12-18T11:00:00Z',
    deletionState: 'active',
    filename: 'Fixture.md',
    id,
    location: { type: 'object_store', reference: `store/${id}` },
    mediaType: 'text/markdown',
    owner: { kind: 'user', userId: 'fixture-user' },
    provenance: {},
    retentionPolicy: 'standard',
    sensitivity: 'workspace',
    sizeBytes: 1200,
    sourceArtifactRef: `run:${id}`,
    sourcePrincipal: { kind: 'agent', agentId: OCTY.id },
    updatedAt: '2026-12-18T11:00:00Z',
    version: 1,
    workspaceId: WORKSPACE,
    ...overrides,
  }
}
const land = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve()
  flush()
}

const row = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-result-key]')].find(
    (n) => n.querySelector('[data-result-title]')?.textContent === title
  )!
const age = (title: string) => row(title).querySelector('.tabular-nums')?.textContent
const group = (title: string) =>
  row(title).closest('section[data-result-group]')?.getAttribute('data-result-group')

test('unchanged attended result polls still advance age and week grouping without replacing focused rows', async () => {
  const base = Date.now()
  jest.useFakeTimers()
  jest.setSystemTime(base)
  const week = 7 * 24 * 60 * 60 * 1000
  const records = [
    artifact({ filename: 'Recent fixture.md', createdAt: new Date(base - 59_000).toISOString() }),
    artifact({
      filename: 'Boundary fixture.md',
      createdAt: new Date(base - week + 30_000).toISOString(),
    }),
  ]
  let reads = 0
  const port: Port = {
    listArtifactsPage: async () => {
      reads++
      return { artifacts: structuredClone(records) }
    },
    listTasks: async () => [],
    listProjects: async () => [],
  }
  // Polling is attended in this visible, focused fixture.
  const previous = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  try {
    dispose = render(
      () => (
        <AgentResults
          port={port}
          workspaceId={WORKSPACE}
          agent={OCTY}
          channelId={CHANNEL}
          onOpenConversation={() => {}}
        />
      ),
      document.body
    )
    await land()
    expect(age('Recent fixture.md')).toBe('now')
    expect(age('Boundary fixture.md')).toBe('6d')
    expect(group('Boundary fixture.md')).toBe('This week')
    const focused = row('Recent fixture.md').querySelector<HTMLButtonElement>('button')!
    focused.focus()
    const before = reads
    jest.advanceTimersByTime(60_000)
    await land()
    expect(reads).toBeGreaterThan(before)
    expect({ age: age('Recent fixture.md'), group: group('Boundary fixture.md') }).toEqual({
      age: '1m',
      group: 'Earlier',
    })
    expect(age('Boundary fixture.md')).toBe(
      model.resultAge(records[1]!.createdAt, new Date(base + 60_000))
    )
    expect(row('Recent fixture.md').querySelector('button')).toBe(focused)
    expect(document.activeElement).toBe(focused)
    const hiddenReads = reads
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    jest.advanceTimersByTime(60_000)
    await land()
    expect(reads).toBe(hiddenReads)
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await land()
    expect(reads).toBeGreaterThan(hiddenReads)
    expect(age('Recent fixture.md')).toBe('2m')
  } finally {
    dispose?.()
    dispose = undefined
    if (previous) Object.defineProperty(document, 'visibilityState', previous)
    else delete (document as unknown as Record<string, unknown>).visibilityState
    jest.useRealTimers()
  }
})
