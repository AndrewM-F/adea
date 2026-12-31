// A large transcript's rows are projected and re-projected many times: first mount, an unchanged
// refresh that republishes fresh message objects and artifact maps, one status/content update, and
// a search-target selection move. This fixture holds realistic mixtures of speakers, briefs,
// attachments, statuses, actions and markdown bodies, and counts the formats, scans, projections
// and agent/artifact lookups each operation performs.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush, For } = await import('solid-js')
const { MessageRow } = await import('../../src/message-row')

const COUNT = 180
const MOUNT_RUNS = 9
const RUNS = 21
const WARMUP = 2
const CURRENT_USER = 'user-1'
const BASE_MS = Date.parse('2026-01-01T09:00:00Z')
const timeAt = (index: number) => new Date(BASE_MS + index * 20_000).toISOString()

type Counters = {
  timeFormats: number
  bodyTrims: number
  figureScans: number
  artifactReads: number
  artifactGets: number
  agentValues: number
  agentYields: number
  agentGets: number
  nodeClones: number
}

const counters: Counters = {
  timeFormats: 0,
  bodyTrims: 0,
  figureScans: 0,
  artifactReads: 0,
  artifactGets: 0,
  agentValues: 0,
  agentYields: 0,
  agentGets: 0,
  nodeClones: 0,
}

const resetCounters = () => {
  for (const key of Object.keys(counters) as (keyof Counters)[]) counters[key] = 0
}

const fixtureBodies = new Set<string>()

function bodyFor(index: number): string {
  const kind = index % 20
  if (kind < 8) {
    // The reader's own messages: plain text, some multiline.
    return index % 5 === 0
      ? `Deploy check ${index}: looks green.\nRun it again?`
      : `Ship it for row ${index}.`
  }
  if (kind === 8 || kind === 9) return `Sounds good to me, row ${index}.`
  if (kind === 18)
    return [
      `**Morning brief for ${index}**`,
      '',
      `- [Item ${index}](https://example.test/${index}) is ready`,
      '- Two checks are waiting on your answer',
      '- Nothing else needs you yet',
    ].join('\n')
  if (kind === 19)
    return [
      `**Check-in ${index}**`,
      '',
      `The build for \`row-${index}\` finished, and the test run is green.`,
      'Should I open the next task?',
    ].join('\n')
  if (kind === 15) return `Workspace state is ready for turn ${index}.`
  const intro = `Checked row ${index} and the workspace state.`
  const bullets = [
    `- Tests pass for \`row-${index}\``,
    `- Waiting on review for [change ${index}](https://example.test/changes/${index})`,
  ].join('\n')
  if (index % 6 < 2)
    return [
      intro,
      '',
      bullets,
      '',
      '```ts',
      `const row = ${index}`,
      'console.log(row)',
      '```',
      '',
      'Done.',
    ].join('\n')
  return [intro, '', bullets, '', 'All set, no further action needed for this item.'].join('\n')
}

for (let index = 0; index < COUNT; index += 1) fixtureBodies.add(bodyFor(index))
const updatedContentBody = 'Updated agent reply.\n\n- Tests still pass\n- Ready to merge'
fixtureBodies.add(updatedContentBody)

const ARTIFACT_COUNT = 160
const artifacts: ArtifactSummary[] = Array.from({ length: ARTIFACT_COUNT }, (_, index) => {
  const mediaTypes = [
    'text/markdown',
    'image/png',
    'application/json',
    'application/pdf',
    'application/zip',
  ]
  const availability = (
    [
      'available',
      'available',
      'available',
      'pending',
      'failed',
      'quarantined',
      'unavailable',
    ] as const
  )[index % 7]!
  const values = {
    id: `artifact-${index}`,
    availability,
    deletionState: index % 17 === 0 ? ('deleted' as const) : ('active' as const),
    filename: `report-${index}.${mediaTypes[index % mediaTypes.length]!.split('/')[1]}`,
    mediaType: mediaTypes[index % mediaTypes.length]!,
    sizeBytes: 1024 * (index + 1) + index * 13,
  }
  const artifact = { id: values.id } as ArtifactSummary
  for (const field of [
    'mediaType',
    'filename',
    'sizeBytes',
    'availability',
    'deletionState',
  ] as const)
    Object.defineProperty(artifact, field, {
      enumerable: true,
      get() {
        counters.artifactReads += 1
        return values[field]
      },
    })
  return artifact
})

const artifactEntries = artifacts.map((artifact) => [artifact.id, artifact] as const)

function artifactIdsFor(index: number): string[] {
  if (index % 4 === 0) {
    const count = 2 + (index % 3)
    return Array.from(
      { length: count },
      (_, offset) => `artifact-${(index * 7 + offset * 13) % ARTIFACT_COUNT}`
    )
  }
  if (index % 11 === 0) return [`artifact-${(index * 11) % ARTIFACT_COUNT}`]
  if (index % 13 === 0) return [`artifact-missing-${index}`]
  return []
}

function senderFor(index: number): MessageSummary['sender'] {
  const kind = index % 20
  if (kind < 8) return { kind: 'user', userId: CURRENT_USER }
  if (kind === 8 || kind === 9) return { kind: 'user', userId: 'user-2' }
  if (kind === 18) return { kind: 'system', systemId: 'octy.brief' }
  if (kind === 19) return { kind: 'system', systemId: 'octy.check_in' }
  if (kind === 15) return { kind: 'system', systemId: 'adea' }
  return { kind: 'agent', agentId: `agent-${index % 19}` }
}

const agents = Array.from({ length: 24 }, (_, index) => ({
  id: `agent-${index}`,
  name: index === 20 ? 'Octy' : `Agent ${index}`,
  isWorkspaceLead: index === 20,
})) as unknown as AgentSummary[]

const personLabelFor = (index: number) =>
  index % 20 === 8 || index % 20 === 9 ? 'Dana' : undefined

function makeMessage(index: number, version = 0): MessageSummary {
  const createdAt = timeAt(index)
  const sender = senderFor(index)
  return {
    id: `message-${index}`,
    workspaceId: 'workspace-1',
    channelId: 'channel-1',
    bodyText: bodyFor(index),
    artifactIds: artifactIdsFor(index),
    mentions: [],
    deleted: index % 23 === 0,
    ...(index % 11 === 0
      ? { editedAt: new Date(Date.parse(createdAt) + 30_000).toISOString() }
      : {}),
    sender,
    sequence: index + 1,
    version,
    createdAt,
    updatedAt: createdAt,
    ...(index % 9 === 0 ? { threadRootMessageId: `root-${index}` } : {}),
    ...(index % 17 === 0 ? { taskId: `task-${index}` } : {}),
  }
}

/** A refetch of the same rows: fresh objects and arrays, with the same displayed content. */
function refreshedMessage(message: MessageSummary, version: number): MessageSummary {
  return {
    ...message,
    sender: { ...message.sender },
    artifactIds: [...message.artifactIds],
    mentions: [...message.mentions],
    version,
    updatedAt: new Date(Date.parse(message.updatedAt) + 60_000).toISOString(),
  }
}

function countedAgentsMap() {
  const target = new Map(agents.map((agent) => [agent.id, agent]))
  const proxy = new Proxy(target, {
    get(map, property) {
      if (property === 'values') {
        return () => {
          counters.agentValues += 1
          const iterator = map.values()
          return {
            next() {
              const result = iterator.next()
              if (!result.done) counters.agentYields += 1
              return result
            },
            [Symbol.iterator]() {
              return this
            },
          }
        }
      }
      if (property === 'get') {
        return (key: string) => {
          counters.agentGets += 1
          return map.get(key)
        }
      }
      const value = Reflect.get(map, property, map)
      return typeof value === 'function' ? value.bind(map) : value
    },
  }) as ReadonlyMap<string, AgentSummary>
  return proxy
}

function countedArtifactsMap() {
  const target = new Map(artifactEntries)
  return new Proxy(target, {
    get(map, property) {
      if (property === 'get') {
        return (key: string) => {
          counters.artifactGets += 1
          return map.get(key)
        }
      }
      const value = Reflect.get(map, property, map)
      return typeof value === 'function' ? value.bind(map) : value
    },
  }) as ReadonlyMap<string, ArtifactSummary>
}

type RowHandle = {
  id: string
  message: () => MessageSummary
  setMessage: (message: MessageSummary) => void
  pending: () => boolean
  setPending: (pending: boolean) => void
}

function makeRowHandles(): RowHandle[] {
  return Array.from({ length: COUNT }, (_, index) => {
    const message = makeMessage(index)
    const [current, setCurrent] = createSignal<MessageSummary>(message)
    const [pending, setPending] = createSignal(index % 29 === 0 && index % 20 < 8)
    return {
      id: `message-${index}`,
      message: current,
      setMessage: (next) => setCurrent(next),
      pending,
      setPending,
    }
  })
}

const CONTENT_ROW = 13 // an agent markdown row with a code fence
const STATUS_ROW = 87 // the reader's own pending message
const SELECT_FROM = 'message-6'
const SELECT_TO = 'message-166'

function installInstrumentation() {
  const formatDescriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  const originalFormat = formatDescriptor.get!
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: true,
    enumerable: false,
    get() {
      const bound = originalFormat.call(this)
      return (date: Date | number) => {
        counters.timeFormats += 1
        return bound(date)
      }
    },
  })
  const originalCloneNode = Node.prototype.cloneNode
  Node.prototype.cloneNode = function (this: Node, deep?: boolean) {
    counters.nodeClones += 1
    return originalCloneNode.call(this, deep)
  } as typeof Node.prototype.cloneNode
  const originalTrim = String.prototype.trim
  const trimSpy = spyOn(String.prototype, 'trim').mockImplementation(function (this: string) {
    if (fixtureBodies.has(this)) counters.bodyTrims += 1
    return originalTrim.call(this)
  })
  const originalIncludes = String.prototype.includes
  const includesSpy = spyOn(String.prototype, 'includes').mockImplementation(function (
    this: string,
    search: string,
    position?: number
  ) {
    if (fixtureBodies.has(this) && (search === '```' || search === '~~~')) counters.figureScans += 1
    return originalIncludes.call(this, search, position)
  })
  return () => {
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', formatDescriptor)
    Node.prototype.cloneNode = originalCloneNode
    trimSpy.mockRestore()
    includesSpy.mockRestore()
  }
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

type Harness = {
  container: HTMLElement
  rows: RowHandle[]
  setArtifacts: (map: ReadonlyMap<string, ArtifactSummary>) => void
  setSearchTarget: (id: string) => void
  dispose: () => void
}

function mountList(rows: RowHandle[]): Harness {
  const agentMap = countedAgentsMap()
  const [artifactsMap, setArtifacts] = createSignal(countedArtifactsMap())
  const [searchTarget, setSearchTarget] = createSignal<string | undefined>(SELECT_FROM)
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <div data-list="">
        <For each={rows}>
          {(row) => (
            <MessageRow
              agents={agentMap}
              artifacts={artifactsMap()}
              currentUserId={CURRENT_USER}
              highlighted={row.id === searchTarget()}
              message={row.message()}
              pending={row.pending()}
              personLabel={personLabelFor(Number(row.id.slice('message-'.length)))}
              onOpenTask={() => undefined}
              onOpenThread={() => undefined}
              onThreadIntent={() => undefined}
              retry={
                Number(row.id.slice('message-'.length)) % 37 === 0 ? () => undefined : undefined
              }
              notSent={Number(row.id.slice('message-'.length)) % 53 === 0}
            />
          )}
        </For>
      </div>
    ),
    container
  )
  return {
    container,
    rows,
    setArtifacts,
    setSearchTarget,
    dispose: () => {
      dispose?.()
      dispose = undefined
      container.remove()
    },
  }
}

const quantile = (samples: readonly number[], fraction: number) => {
  const sorted = samples.toSorted((a, b) => a - b)
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
}

const measure = async (runs: number, operation: () => void) => {
  for (let warm = 0; warm < WARMUP; warm += 1) {
    operation()
    flush()
    await Promise.resolve()
  }
  const samples: number[] = []
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now()
    operation()
    flush()
    samples.push(performance.now() - started)
    await Promise.resolve()
  }
  return { median: quantile(samples, 0.5), p95: quantile(samples, 0.95) }
}

const countOperation = async (operation: () => void) => {
  resetCounters()
  const records: MutationRecord[] = []
  const observer = new MutationObserver((entries) => records.push(...entries))
  observer.observe(document.body, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  operation()
  flush()
  await Promise.resolve()
  records.push(...observer.takeRecords())
  observer.disconnect()
  return { counts: { ...counters }, mutations: records.length }
}

test('large message list projection metrics', async () => {
  const restore = installInstrumentation()
  try {
    const rows = makeRowHandles()
    // Warm the module-level formatters and caches before measuring, as a live session is.
    const warm = mountList(makeRowHandles())
    warm.dispose()

    const mountTimes: number[] = []
    for (let run = 0; run < MOUNT_RUNS; run += 1) {
      const started = performance.now()
      const mounted = mountList(makeRowHandles())
      mountTimes.push(performance.now() - started)
      mounted.dispose()
    }
    const mountCount = await countOperation(() => {
      const mounted = mountList(makeRowHandles())
      mounted.dispose()
    })
    const mount = { median: quantile(mountTimes, 0.5), p95: quantile(mountTimes, 0.95) }

    const harness = mountList(rows)
    expect(harness.container.querySelectorAll('article[data-slot="message"]')).toHaveLength(COUNT)
    const rowNodes = [...harness.container.querySelectorAll('article[data-slot="message"]')]
    const focusTarget = harness.container.querySelector<HTMLButtonElement>(
      'article[data-message-id="message-31"] button[aria-label="Thread"]'
    )!
    expect(focusTarget).not.toBeNull()
    focusTarget.focus()
    expect(document.activeElement).toBe(focusTarget)
    expect(
      harness.container.querySelector('article[data-message-id="message-13"]')?.textContent
    ).toContain('Checked row 13')
    expect(
      harness.container
        .querySelector('article[data-message-id="message-87"]')
        ?.getAttribute('aria-busy')
    ).toBe('true')
    expect(
      harness.container
        .querySelector('article[data-message-id="message-6"]')
        ?.parentElement?.getAttribute('data-highlighted')
    ).toBe('true')

    const refreshBatches = Array.from({ length: WARMUP + RUNS + 1 }, (_, run) =>
      rows.map((row) => refreshedMessage(row.message(), 100 + run))
    )
    const artifactMaps = Array.from({ length: WARMUP + RUNS + 1 }, () => countedArtifactsMap())
    let refreshIndex = 0
    const refresh = () => {
      const batchMessages = refreshBatches[refreshIndex]!
      const batchArtifacts = artifactMaps[refreshIndex]!
      refreshIndex += 1
      rows.forEach((row, index) => row.setMessage(batchMessages[index]!))
      harness.setArtifacts(batchArtifacts)
    }
    const refreshCount = await countOperation(refresh)
    const refreshTime = await measure(RUNS, refresh)
    expect(
      [...harness.container.querySelectorAll('article[data-slot="message"]')].every(
        (node, index) => node === rowNodes[index]
      )
    ).toBe(true)
    expect(document.activeElement).toBe(focusTarget)
    expect(
      harness.container.querySelector('article[data-message-id="message-13"]')?.textContent
    ).toContain('Checked row 13')
    expect(
      harness.container
        .querySelector('article[data-message-id="message-157"]')
        ?.getAttribute('aria-label')
    ).toBe('Agent 5')

    const contentBase = rows[CONTENT_ROW]!.message()
    const contentVariants = Array.from({ length: WARMUP + RUNS + 1 }, (_, run) => ({
      ...contentBase,
      bodyText: run % 2 === 0 ? updatedContentBody : bodyFor(CONTENT_ROW),
      editedAt: new Date(BASE_MS + run * 1000).toISOString(),
      version: 500 + run,
      updatedAt: new Date(BASE_MS + run * 2000).toISOString(),
    }))
    let updateIndex = 0
    const update = () => {
      const variant = contentVariants[updateIndex]!
      updateIndex += 1
      rows[CONTENT_ROW]!.setMessage(variant)
      rows[STATUS_ROW]!.setPending(updateIndex % 2 === 0)
    }
    const updateCount = await countOperation(update)
    expect(
      harness.container.querySelector('article[data-message-id="message-13"]')?.textContent
    ).toContain('Updated agent reply.')
    expect(
      harness.container
        .querySelector('article[data-message-id="message-87"]')
        ?.getAttribute('aria-busy')
    ).toBeNull()
    expect(
      harness.container.querySelector(
        'article[data-message-id="message-87"] [aria-label="Sending"]'
      )
    ).toBeNull()
    const updateTime = await measure(RUNS, update)
    expect(
      [...harness.container.querySelectorAll('article[data-slot="message"]')].every(
        (node, index) => node === rowNodes[index]
      )
    ).toBe(true)
    expect(document.activeElement).toBe(focusTarget)

    let target = SELECT_FROM
    const select = () => {
      target = target === SELECT_FROM ? SELECT_TO : SELECT_FROM
      harness.setSearchTarget(target)
    }
    const selectCount = await countOperation(select)
    const highlighted = harness.container.querySelector(
      'article[data-message-id="message-166"]'
    )?.parentElement
    expect(highlighted?.getAttribute('data-highlighted')).toBe('true')
    expect(highlighted?.className).toContain('bg-primary-subtle')
    expect(
      harness.container
        .querySelector('article[data-message-id="message-6"]')
        ?.parentElement?.getAttribute('data-highlighted')
    ).toBeNull()
    const selectTime = await measure(RUNS, select)
    expect(
      [...harness.container.querySelectorAll('article[data-slot="message"]')].every(
        (node, index) => node === rowNodes[index]
      )
    ).toBe(true)
    expect(document.activeElement).toBe(focusTarget)

    const report = {
      rows: COUNT,
      mount: { ...mount, ...mountCount },
      refresh: { ...refreshTime, ...refreshCount },
      update: { ...updateTime, ...updateCount },
      selection: { ...selectTime, ...selectCount },
    }
    console.log('message-row-projection', JSON.stringify(report, null, 2))

    // Deterministic budgets: unchanged refresh and selection touch no formatter, scan, artifact
    // projection or agent lookup, and one content/status update re-derives only its own row.
    expect(report.mount.counts.timeFormats).toBeLessThanOrEqual(40)
    expect(report.mount.counts.bodyTrims).toBeLessThanOrEqual(200)
    expect(report.mount.counts.figureScans).toBeLessThanOrEqual(170)
    expect(report.mount.counts.artifactReads).toBe(0)
    expect(report.mount.counts.artifactGets).toBeLessThanOrEqual(160)
    expect(report.mount.counts.agentValues).toBeLessThanOrEqual(20)
    expect(report.mount.counts.agentYields).toBeLessThanOrEqual(400)
    expect(report.mount.counts.agentGets).toBeLessThanOrEqual(70)
    expect(report.mount.counts.nodeClones).toBeLessThanOrEqual(18_000)

    expect(report.refresh.counts.timeFormats).toBe(0)
    expect(report.refresh.counts.bodyTrims).toBe(0)
    expect(report.refresh.counts.figureScans).toBe(0)
    expect(report.refresh.counts.artifactReads).toBe(0)
    expect(report.refresh.counts.artifactGets).toBeLessThanOrEqual(160)
    expect(report.refresh.counts.agentValues).toBe(0)
    expect(report.refresh.counts.agentYields).toBe(0)
    expect(report.refresh.counts.agentGets).toBe(0)
    expect(report.refresh.mutations).toBe(0)
    expect(report.refresh.counts.nodeClones).toBe(0)

    expect(report.update.counts.timeFormats).toBe(0)
    expect(report.update.counts.bodyTrims).toBeLessThanOrEqual(1)
    expect(report.update.counts.figureScans).toBeLessThanOrEqual(2)
    expect(report.update.counts.artifactReads).toBe(0)
    expect(report.update.counts.agentValues).toBe(0)
    expect(report.update.counts.agentGets).toBe(0)
    expect(report.update.mutations).toBeLessThanOrEqual(20)
    expect(report.update.counts.nodeClones).toBeLessThanOrEqual(2)

    expect(report.selection.counts.timeFormats).toBe(0)
    expect(report.selection.counts.bodyTrims).toBe(0)
    expect(report.selection.counts.figureScans).toBe(0)
    expect(report.selection.counts.artifactReads).toBe(0)
    expect(report.selection.counts.agentValues).toBe(0)
    expect(report.selection.counts.agentGets).toBe(0)
    expect(report.selection.mutations).toBeLessThanOrEqual(8)
    expect(report.selection.counts.nodeClones).toBe(0)
  } finally {
    restore()
  }
}, 30_000)
