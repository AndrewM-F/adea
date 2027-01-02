// Message composer at scale: many Agents, Artifacts and attached Artifacts. Measures the render,
// projection and input hot paths across mount, an unchanged refresh, typing, mention/attachment
// selection and submit, and pins the deterministic work (array operands, element reads, folds,
// regex/format checks and collection allocations) so repeated scans or projections cannot return.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { workspaceStore } = await import('@adea-ai/state')
const { MessageComposer } = await import('../../src/message-composer')
const { parseAgentMentions } = await import('../../src/workspace-text-match')
const { until } = await import('./until')

const REPORT = process.env.MESSAGE_COMPOSER_PERF_REPORT === '1'
const WORKSPACE = 'w-composer-perf'
const CHANNEL = 'channel-composer-perf'
const AGENT_COUNT = 480
const ARTIFACT_COUNT = 800
const OLDER_COUNT = 120
const ATTACHMENT_COUNT = 24
const DRAFT_LINES = 48

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  workspaceStore.setState({ drafts: {}, draftAttachments: {} })
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const pad = (value: number, size = 4) => String(value).padStart(size, '0')
const departments = [
  'Research',
  'Release',
  'Runtime',
  'Review',
  'Build',
  'Deploy',
  'Support',
  'Design',
  'Data',
  'Docs',
  'Finance',
  'Legal',
]

function makeAgents(): AgentSummary[] {
  return [
    { id: '1a2b-x', name: 'Rhea' },
    { id: '9f8e-y', name: 'Rhea' },
    { id: 'zoe', name: 'Zoé Laurent' },
    ...Array.from({ length: AGENT_COUNT - 3 }, (_, offset) => {
      const index = offset + 3
      return {
        id: `agent-${pad(index)}`,
        name: `${index % 11 === 0 ? 'Zoé' : departments[index % departments.length]} Agent ${pad(index)}`,
        workspaceId: WORKSPACE,
        lifecycleState: 'active',
      }
    }),
  ] as AgentSummary[]
}

const mediaTypes = [
  'text/markdown',
  'text/plain',
  'image/png',
  'application/json',
  'application/pdf',
  'application/zip',
  'application/octet-stream',
  'application/javascript',
]

function makeArtifacts(count: number, prefix: string): ArtifactSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${pad(index)}`,
    filename:
      index % 3 === 0
        ? `launch brief ${pad(index)}.md`
        : index % 3 === 1
          ? `notes ${pad(index)}.txt`
          : `render ${pad(index)}.png`,
    availability: index % 37 === 0 ? 'quarantined' : index % 23 === 0 ? 'pending' : 'available',
    deletionState: index % 41 === 0 ? 'deleted' : 'active',
    mediaType: mediaTypes[index % mediaTypes.length]!,
    sizeBytes: 512 + index * 137,
    createdAt: `2026-01-${pad(1 + (index % 28), 2)}T10:00:00.000Z`,
    updatedAt: `2026-01-${pad(1 + (index % 28), 2)}T10:00:00.000Z`,
    workspaceId: WORKSPACE,
    sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: 'node-perf' },
  })) as unknown as ArtifactSummary[]
}

const cloneAgents = (agents: readonly AgentSummary[]): AgentSummary[] =>
  agents.map((agent) => ({ ...agent }))
const cloneArtifacts = (artifacts: readonly ArtifactSummary[]): ArtifactSummary[] =>
  artifacts.map((artifact) => ({
    ...artifact,
    sourcePrincipal: { ...artifact.sourcePrincipal },
  }))

const baseDraft = Array.from(
  { length: DRAFT_LINES },
  (_, index) =>
    `Paragraph ${index + 1}: please review the workspace changes, note any regressions, and keep the draft intact while the catalog refreshes in the background.`
).join('\n')

const messageText = () =>
  `Review @Rhea and @agent-0003 please; ignore @unknown and mail@example.com.`

const artifacts = makeArtifacts(ARTIFACT_COUNT, 'artifact')
const olderRows = makeArtifacts(OLDER_COUNT, 'older')
const draftLookupRows = makeArtifacts(8, 'draft-row')
const agents = makeAgents()
const attachmentIds = [
  ...Array.from(
    { length: ATTACHMENT_COUNT - 1 },
    (_, index) => artifacts[(index * 29 + 5) % ARTIFACT_COUNT]!.id
  ),
  olderRows[3]!.id,
].filter((id, index, all) => all.indexOf(id) === index)

const counters = {
  scans: 0,
  operands: 0,
  elementReads: 0,
  folds: 0,
  lowers: 0,
  regexTests: 0,
  matches: 0,
  matchChars: 0,
  maps: 0,
  sets: 0,
}

const isIndex = (property: string) => {
  if (property.length === 0) return false
  if (property.length > 1 && property.charCodeAt(0) === 48) return false
  for (let index = 0; index < property.length; index += 1) {
    const code = property.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

function countedArray<T>(items: readonly T[]): readonly T[] {
  return new Proxy(items as T[], {
    get(target, property, receiver) {
      if (typeof property === 'string' && isIndex(property)) counters.elementReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
}

const trackedMethods = [
  'filter',
  'map',
  'find',
  'findIndex',
  'some',
  'every',
  'includes',
  'toSorted',
  'sort',
  'flatMap',
  'join',
] as const
const originalArrayMethods = new Map<string, unknown>()
const originalNormalize = String.prototype.normalize
const originalLocaleLower = String.prototype.toLocaleLowerCase
const originalLower = String.prototype.toLowerCase
const originalMatch = String.prototype.match
const originalRegexTest = RegExp.prototype.test
const OriginalMap = globalThis.Map
const OriginalSet = globalThis.Set

function startInstrumenting() {
  for (const name of trackedMethods) {
    const original = (
      Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
    )[name]!
    originalArrayMethods.set(name, original)
    ;(Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[name] =
      function (this: unknown[]) {
        counters.scans += 1
        counters.operands += this.length
        return original.apply(this, arguments as unknown as never[])
      }
  }
  ;(String.prototype as unknown as Record<string, unknown>)['normalize'] = function (
    this: string,
    ...args: Parameters<string['normalize']>
  ) {
    counters.folds += 1
    return originalNormalize.apply(this, args)
  }
  ;(String.prototype as unknown as Record<string, unknown>)['toLocaleLowerCase'] = function (
    this: string,
    ...args: Parameters<string['toLocaleLowerCase']>
  ) {
    counters.lowers += 1
    return originalLocaleLower.apply(this, args)
  }
  ;(String.prototype as unknown as Record<string, unknown>)['toLowerCase'] = function (
    this: string
  ) {
    counters.lowers += 1
    return originalLower.call(this)
  }
  ;(String.prototype as unknown as Record<string, unknown>)['match'] = function (
    this: string,
    ...args: Parameters<string['match']>
  ) {
    counters.matches += 1
    counters.matchChars += this.length
    return originalMatch.apply(this, args)
  }
  ;(RegExp.prototype as unknown as Record<string, unknown>)['test'] = function (
    this: RegExp,
    ...args: Parameters<RegExp['test']>
  ) {
    counters.regexTests += 1
    return originalRegexTest.apply(this, args)
  }
  globalThis.Map = class CountingMap<K, V> extends OriginalMap<K, V> {
    constructor(...args: never[]) {
      super(...args)
      counters.maps += 1
    }
  } as unknown as MapConstructor
  globalThis.Set = class CountingSet<T> extends OriginalSet<T> {
    constructor(...args: never[]) {
      super(...args)
      counters.sets += 1
    }
  } as unknown as SetConstructor
}

function stopInstrumenting() {
  for (const [name, original] of originalArrayMethods) {
    ;(Array.prototype as unknown as Record<string, unknown>)[name] = original
  }
  originalArrayMethods.clear()
  ;(String.prototype as unknown as Record<string, unknown>)['normalize'] = originalNormalize
  ;(String.prototype as unknown as Record<string, unknown>)['toLocaleLowerCase'] =
    originalLocaleLower
  ;(String.prototype as unknown as Record<string, unknown>)['toLowerCase'] = originalLower
  ;(String.prototype as unknown as Record<string, unknown>)['match'] = originalMatch
  ;(RegExp.prototype as unknown as Record<string, unknown>)['test'] = originalRegexTest
  globalThis.Map = OriginalMap
  globalThis.Set = OriginalSet
}

function resetCounters() {
  counters.scans = 0
  counters.operands = 0
  counters.elementReads = 0
  counters.folds = 0
  counters.lowers = 0
  counters.regexTests = 0
  counters.matches = 0
  counters.matchChars = 0
  counters.maps = 0
  counters.sets = 0
}

function snapshotCounters() {
  return { ...counters }
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function p95(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

const timing = (samples: readonly number[]) => ({
  median: round(median(samples)),
  p95: round(p95(samples)),
})

function setDraftOnField(field: HTMLTextAreaElement, value: string) {
  field.value = value
  field.setSelectionRange(value.length, value.length)
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  flush()
}

type MountOptions = Readonly<{
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  older?: readonly ArtifactSummary[]
  draft?: string
  withDraftLookup?: boolean
  onSubmit?: (submission: {
    artifactIds: readonly string[]
    bodyText: string
    idempotencyKey: string
    mentions: readonly unknown[]
  }) => Promise<void> | void
}>

function mountComposer(options: MountOptions) {
  const [agentsSignal, setAgents] = createSignal(options.agents)
  const [artifactsSignal, setArtifacts] = createSignal(options.artifacts)
  const [olderSignal, setOlder] = createSignal(options.older ?? [])
  const [draftSignal, setDraft] = createSignal(options.draft ?? '')
  const submissions: Parameters<NonNullable<MountOptions['onSubmit']>>[0][] = []
  const [lookupRows] = createSignal(options.withDraftLookup ? draftLookupRows : [])
  const pager = {
    get older() {
      return olderSignal()
    },
    get hasOlder() {
      return true
    },
    get loading() {
      return false
    },
    get failed() {
      return false
    },
    loadOlder: async () => undefined,
    useDraftLookup: () => ({
      get artifacts() {
        return lookupRows()
      },
      get fetching() {
        return false
      },
    }),
  }
  const root = document.createElement('div')
  document.body.append(root)
  const disposeView = render(
    () => (
      <MessageComposer
        agents={agentsSignal()}
        artifacts={artifactsSignal()}
        artifactPager={pager}
        channelId={CHANNEL}
        draft={draftSignal()}
        onDraftChange={setDraft}
        onSubmit={async (submission) => {
          submissions.push(submission)
          await options.onSubmit?.(submission)
        }}
      />
    ),
    root
  )
  flush()
  return {
    root,
    submissions,
    setAgents,
    setArtifacts,
    setOlder,
    setDraft,
    draft: draftSignal,
    dispose: () => {
      disposeView()
      root.remove()
    },
  }
}

const fieldOf = (root: HTMLElement) =>
  root.querySelector<HTMLTextAreaElement>('textarea[data-input-group-control]')!
const optionsOf = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[role="option"]')]
const chipsOf = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>(
    '[aria-label="Selected attachments"] [data-slot="attachment"]'
  ),
]
const attachButton = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
    /Attach an Artifact|add an Artifact/.test(button.getAttribute('aria-label') ?? '')
  )!
const attachMenu = () => document.querySelector('[role="group"][aria-label="Attach Artifact"]')
const menuOptions = () => [...(attachMenu()?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
const settle = async () => {
  flush()
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

test('message composer at scale keeps deterministic work bounded across render paths', async () => {
  const countedAgents = countedArray(agents)
  const countedArtifacts = countedArray(artifacts)
  const countedOlder = countedArray(olderRows)
  const initialAttachments = attachmentIds
  workspaceStore.setState({
    drafts: {},
    draftAttachments: { [CHANNEL]: initialAttachments },
  })
  flush()

  // Warm the lazy mention list and attachment popover once, outside the measured work.
  const warmView = mountComposer({
    agents: countedAgents,
    artifacts: countedArtifacts,
    older: countedOlder,
    draft: `${baseDraft} @re`,
    withDraftLookup: true,
  })
  await until(() => optionsOf(warmView.root).length > 0, 'the warm mention list')
  attachButton(warmView.root).click()
  flush()
  await settle()
  warmView.dispose()
  document.body.innerHTML = ''
  workspaceStore.setState({
    drafts: {},
    draftAttachments: { [CHANNEL]: initialAttachments },
  })
  flush()

  const mountTimes: number[] = []
  resetCounters()
  startInstrumenting()
  let mountCounts = snapshotCounters()
  try {
    for (let run = 0; run < 9; run += 1) {
      resetCounters()
      const started = performance.now()
      const view = mountComposer({
        agents: countedAgents,
        artifacts: countedArtifacts,
        older: countedOlder,
        draft: baseDraft,
        withDraftLookup: true,
      })
      mountTimes.push(performance.now() - started)
      mountCounts = snapshotCounters()
      view.dispose()
      document.body.innerHTML = ''
    }
  } finally {
    stopInstrumenting()
  }

  const [agentsSignal, setAgentsSignal] = createSignal(countedAgents)
  const [artifactsSignal, setArtifactsSignal] = createSignal(countedArtifacts)
  const [olderSignal, setOlderSignal] = createSignal(countedOlder)
  const [draftSignal, setDraftSignal] = createSignal(`${baseDraft} @re`)
  const submitted: Parameters<NonNullable<MountOptions['onSubmit']>>[0][] = []
  const [lookupRows] = createSignal(draftLookupRows)
  const pager = {
    get older() {
      return olderSignal()
    },
    get hasOlder() {
      return true
    },
    get loading() {
      return false
    },
    get failed() {
      return false
    },
    loadOlder: async () => undefined,
    useDraftLookup: () => ({
      get artifacts() {
        return lookupRows()
      },
      get fetching() {
        return false
      },
    }),
  }
  const root = document.createElement('div')
  document.body.append(root)
  const disposeMain = render(
    () => (
      <MessageComposer
        agents={agentsSignal()}
        artifacts={artifactsSignal()}
        artifactPager={pager}
        channelId={CHANNEL}
        draft={draftSignal()}
        onDraftChange={setDraftSignal}
        onSubmit={async (submission) => {
          submitted.push(submission)
        }}
      />
    ),
    root
  )
  dispose = disposeMain
  flush()
  await until(() => optionsOf(root).length > 0, 'the main mention list')
  await settle()
  const mountNodes = {
    textarea: fieldOf(root),
    chips: chipsOf(root),
    attach: attachButton(root),
  }
  expect(mountNodes.textarea).toBeDefined()
  expect(mountNodes.chips).toHaveLength(initialAttachments.length)

  // Unchanged refresh: new arrays with equal cloned objects from the host, mention list open.
  const refreshedAgents = countedArray(cloneAgents(agents))
  const refreshedArtifacts = countedArray(cloneArtifacts(artifacts))
  const refreshedOlder = countedArray(cloneArtifacts(olderRows))
  resetCounters()
  startInstrumenting()
  try {
    setAgentsSignal(refreshedAgents)
    setArtifactsSignal(refreshedArtifacts)
    setOlderSignal(refreshedOlder)
    flush()
  } finally {
    stopInstrumenting()
  }
  const refreshCounts = snapshotCounters()
  await settle()
  expect(fieldOf(root)).toBe(mountNodes.textarea)
  expect(chipsOf(root)).toEqual(mountNodes.chips)
  expect(optionsOf(root)).toHaveLength(5)

  const refreshTimes: number[] = []
  for (let run = 0; run < 31; run += 1) {
    const nextAgents =
      run % 2 === 0 ? countedArray(cloneAgents(agents)) : countedArray(cloneAgents(agents))
    const nextArtifacts = countedArray(cloneArtifacts(artifacts))
    const nextOlder = countedArray(cloneArtifacts(olderRows))
    const started = performance.now()
    setAgentsSignal(nextAgents)
    setArtifactsSignal(nextArtifacts)
    setOlderSignal(nextOlder)
    flush()
    refreshTimes.push(performance.now() - started)
  }
  await settle()
  // Back to the original catalog for the typing and selection paths.
  setAgentsSignal(countedAgents)
  setArtifactsSignal(countedArtifacts)
  setOlderSignal(countedOlder)
  flush()
  await settle()

  // Typing: ordinary prose updates, then rapid @ mention queries over the large catalog.
  const field = fieldOf(root)
  resetCounters()
  startInstrumenting()
  try {
    for (const suffix of ['a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'abcdefgh']) {
      setDraftOnField(field, `${baseDraft} ${suffix}`)
    }
    for (const query of [
      '@',
      '@r',
      '@re',
      '@rel',
      '@release',
      '@release agent 00',
      '@release agent 0003',
      '@zoé',
      '@zoe',
      '@zzzz',
      '@r',
    ]) {
      setDraftOnField(field, `${baseDraft} Ask ${query}`)
    }
  } finally {
    stopInstrumenting()
  }
  const typingCounts = snapshotCounters()
  await settle()
  expect(optionsOf(root).length).toBeGreaterThan(0)

  const draftTimes: number[] = []
  for (let run = 0; run < 31; run += 1) {
    const text = `${baseDraft} Ask ${run % 2 === 0 ? '@re' : '@rel'}`
    const started = performance.now()
    setDraftOnField(field, text)
    draftTimes.push(performance.now() - started)
  }
  await settle()

  // Mention selection, then attachment menu search and selection.
  setDraftOnField(field, `${baseDraft} Ask @release`)
  await settle()
  const mentionOption = optionsOf(root)[0]!
  expect(mentionOption).toBeDefined()
  const firstMention = agents
    .filter(({ name }) => name.toLocaleLowerCase().includes('release'))
    .slice(0, 5)[0]!
  resetCounters()
  startInstrumenting()
  let menuInput: HTMLInputElement | null | undefined
  let firstArtifactOption: HTMLButtonElement | undefined
  try {
    mentionOption.click()
    flush()
    attachButton(root).click()
    flush()
    menuInput = attachMenu()?.querySelector<HTMLInputElement>('[data-slot="menu-search-input"]')
    if (menuInput) {
      menuInput.value = 'brief'
      menuInput.dispatchEvent(new InputEvent('input', { bubbles: true }))
      flush()
    }
    firstArtifactOption = menuOptions().find((candidate) =>
      candidate.textContent?.includes('launch brief')
    )
    firstArtifactOption?.click()
    flush()
  } finally {
    stopInstrumenting()
  }
  const selectionCounts = snapshotCounters()
  expect(menuInput).toBeDefined()
  expect(firstArtifactOption).toBeDefined()
  await settle()
  expect(draftSignal()).toBe(`${baseDraft} Ask @${firstMention.name} `)
  expect(chipsOf(root).some((chip) => chip.textContent?.includes('launch brief'))).toBe(true)

  const selectionTimes: number[] = []
  for (let run = 0; run < 21; run += 1) {
    const started = performance.now()
    const target = menuOptions()[run % Math.max(1, menuOptions().length)]
    if (target) target.click()
    else attachButton(root).click()
    flush()
    selectionTimes.push(performance.now() - started)
  }
  // Close the attachment menu before submitting.
  attachButton(root).click()
  flush()
  await settle()

  // Submit: typed mentions and an attached Artifact travel unchanged in the submission.
  const submitText = messageText()
  const submitAttachment = artifacts[7]!.id
  workspaceStore.getState().changeDraftAttachments(CHANNEL, () => [submitAttachment])
  setDraftSignal(submitText)
  flush()
  await settle()
  expect(chipsOf(root)).toHaveLength(1)
  const expectedMentions = parseAgentMentions(submitText, agents)
  resetCounters()
  startInstrumenting()
  try {
    root
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    flush()
  } finally {
    stopInstrumenting()
  }
  const submitCounts = snapshotCounters()
  await settle()
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toMatchObject({
    artifactIds: [submitAttachment],
    bodyText: submitText,
    mentions: expectedMentions,
  })

  const submitTimes: number[] = []
  for (let run = 0; run < 11; run += 1) {
    workspaceStore.getState().changeDraftAttachments(CHANNEL, () => [submitAttachment])
    setDraftSignal(submitText)
    flush()
    const before = submitted.length
    const started = performance.now()
    root
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    for (let turn = 0; turn < 3; turn += 1) await Promise.resolve()
    flush()
    expect(submitted.length).toBe(before + 1)
    submitTimes.push(performance.now() - started)
  }

  const summary = {
    mount: timing(mountTimes),
    refresh: timing(refreshTimes),
    draftTyping: timing(draftTimes),
    selectionAttachment: timing(selectionTimes),
    submit: timing(submitTimes),
  }
  const counts = {
    mount: mountCounts,
    refresh: refreshCounts,
    typing: typingCounts,
    selectionAttachment: selectionCounts,
    submit: submitCounts,
  }
  if (REPORT) console.log(JSON.stringify({ warmMedianP95: summary, counts }, null, 2))

  // Deterministic bounds: no catalog folding on mount or equal refresh, no full-draft regex scan on
  // typing, no per-row artifact projection or attachment includes scan, and no re-lowercasing the
  // whole catalog on every send.
  expect(mountCounts.folds).toBeLessThanOrEqual(2)
  expect(mountCounts.lowers).toBeLessThanOrEqual(650)
  expect(mountCounts.operands).toBeLessThanOrEqual(12_500)
  expect(mountCounts.elementReads).toBeLessThanOrEqual(1_800)
  expect(mountCounts.matchChars).toBeLessThanOrEqual(100)

  expect(refreshCounts.scans).toBeLessThanOrEqual(300)
  expect(refreshCounts.operands).toBeLessThanOrEqual(3_500)
  expect(refreshCounts.folds).toBeLessThanOrEqual(2)
  expect(refreshCounts.lowers).toBeLessThanOrEqual(250)
  expect(refreshCounts.regexTests).toBeLessThanOrEqual(150)
  expect(refreshCounts.elementReads).toBeLessThanOrEqual(2_800)
  expect(refreshCounts.maps).toBeLessThanOrEqual(2_500)
  expect(refreshCounts.sets).toBeLessThanOrEqual(80)

  expect(typingCounts.matchChars).toBeLessThanOrEqual(3_000)
  expect(typingCounts.matches).toBeLessThanOrEqual(380)
  expect(typingCounts.regexTests).toBeLessThanOrEqual(700)

  expect(selectionCounts.scans).toBeLessThanOrEqual(30_500)
  expect(selectionCounts.operands).toBeLessThanOrEqual(120_000)
  expect(selectionCounts.regexTests).toBeLessThanOrEqual(6_000)
  expect(selectionCounts.matches).toBeLessThanOrEqual(181)
  expect(selectionCounts.matchChars).toBeLessThanOrEqual(2_000)

  expect(submitCounts.elementReads).toBeLessThanOrEqual(20)
  expect(submitCounts.lowers).toBeLessThanOrEqual(120)
  expect(submitCounts.operands).toBeLessThanOrEqual(850)
  expect(submitCounts.scans).toBeLessThanOrEqual(150)

  expect(summary.mount.median).toBeGreaterThan(0)
  expect(Number.isFinite(summary.submit.p95)).toBe(true)
}, 30_000)

test('mention list resets the lit row when the query changes but matches stay the same', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal('@al')
  const smallAgents = [
    { id: 'a1', name: 'Alpha' },
    { id: 'a2', name: 'Alpine' },
  ] as AgentSummary[]
  dispose = render(
    () => (
      <MessageComposer
        agents={smallAgents}
        artifacts={[]}
        channelId={CHANNEL}
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={async () => undefined}
      />
    ),
    root
  )
  flush()
  await until(() => optionsOf(root).length === 2, 'the mention list')
  const field = fieldOf(root)
  setDraftOnField(field, '@al')
  await settle()
  field.focus()
  field.setSelectionRange(field.value.length, field.value.length)
  field.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  )
  flush()
  expect(field.getAttribute('aria-activedescendant')).toBeTruthy()
  setDraftOnField(field, '@alp')
  await settle()
  expect(optionsOf(root)).toHaveLength(2)
  expect(field.hasAttribute('aria-activedescendant')).toBe(false)
})
