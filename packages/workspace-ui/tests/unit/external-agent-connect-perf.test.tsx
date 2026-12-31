// Large external-agent fixtures keep the connect dialog's polling and the carrier's delivery
// projection proportional to the data they look at, rather than rescanning or reallocating it.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAddressedTurn, ApiExternalAgentLink } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, OpenedMessage } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ExternalAgentConnectDialog, dotSetupPrompt, grokSetupPrompt } =
  await import('../../src/external-agent-connect')
const { historyBefore, messagesToDeliver, startExternalAgentCarrier } =
  await import('../../src/external-agent-carrier')
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const NOW = Date.parse('2026-12-17T20:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const WORKSPACE = 'wrk'

type Counts = {
  fieldReads: number
  indexReads: number
  arrayAllocs: number
  arrayScans: number
  trims: number
  parses: number
  maps: number
}

const counts: Counts = {
  fieldReads: 0,
  indexReads: 0,
  arrayAllocs: 0,
  arrayScans: 0,
  trims: 0,
  parses: 0,
  maps: 0,
}

let counting = true
const resetCounts = () => {
  counts.fieldReads = 0
  counts.indexReads = 0
  counts.arrayAllocs = 0
  counts.arrayScans = 0
  counts.trims = 0
  counts.parses = 0
  counts.maps = 0
}

const snapshotCounts = (): Counts => ({ ...counts })

function instrument() {
  const originalFilter = Array.prototype.filter
  const originalMap = Array.prototype.map
  const originalFlatMap = Array.prototype.flatMap
  const originalSome = Array.prototype.some
  const originalToSorted = Array.prototype.toSorted
  const originalParse = Date.parse
  const originalTrim = String.prototype.trim
  const OriginalMap = globalThis.Map
  const CountingMap = function (
    this: unknown,
    ...args: ConstructorParameters<typeof Map>
  ): Map<unknown, unknown> {
    counts.maps += 1
    return new OriginalMap(...args)
  } as unknown as MapConstructor
  CountingMap.prototype = OriginalMap.prototype
  globalThis.Map = CountingMap

  const spies = [
    spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['filter']>
    ) {
      counts.arrayAllocs += 1
      counts.arrayScans += this.length
      return originalFilter.apply(this, args)
    }),
    spyOn(Array.prototype, 'map').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['map']>
    ) {
      counts.arrayAllocs += 1
      counts.arrayScans += this.length
      return originalMap.apply(this, args)
    }),
    spyOn(Array.prototype, 'flatMap').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['flatMap']>
    ) {
      counts.arrayAllocs += 1
      counts.arrayScans += this.length
      return originalFlatMap.apply(this, args)
    }),
    spyOn(Array.prototype, 'toSorted').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['toSorted']>
    ) {
      counts.arrayAllocs += 1
      counts.arrayScans += this.length
      return originalToSorted.apply(this, args)
    }),
    spyOn(Array.prototype, 'some').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['some']>
    ) {
      counts.arrayScans += this.length
      return originalSome.apply(this, args)
    }),
    spyOn(Date, 'parse').mockImplementation((value) => {
      counts.parses += 1
      return originalParse(value)
    }),
    spyOn(String.prototype, 'trim').mockImplementation(function (this: string) {
      counts.trims += 1
      return originalTrim.call(this)
    }),
  ]
  return () => {
    for (const spy of spies) spy.mockRestore()
    globalThis.Map = OriginalMap
  }
}

function countedObject<T extends object>(fields: T): T {
  if (!counting) return fields
  const target = {} as T
  for (const key of Object.keys(fields) as (keyof T)[]) {
    let value = fields[key]
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get() {
        counts.fieldReads += 1
        return value
      },
      set(next) {
        value = next
      },
    })
  }
  return target
}

function countedArray<T>(values: readonly T[]): T[] {
  if (!counting) return values as T[]
  return new Proxy(values as T[], {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
        counts.indexReads += 1
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

type MessageFields = {
  artifactIds: readonly string[]
  bodyText: string | undefined
  channelId: string
  createdAt: string
  deleted: boolean
  externalSessionRef: string | undefined
  id: string
  mentions: readonly never[]
  sender: OpenedMessage['sender']
  sequence: number
  threadRootMessageId: string | undefined
  updatedAt: string
  version: number
  workspaceId: string
}

function messageFields(
  channelId: string,
  sequence: number,
  sender: OpenedMessage['sender'],
  bodyText: string | undefined,
  extra: Partial<MessageFields> = {}
): MessageFields {
  return {
    artifactIds: [],
    bodyText,
    channelId,
    createdAt: new Date(NOW - 60_000).toISOString(),
    deleted: false,
    externalSessionRef: undefined,
    id: `${channelId}-m${sequence}`,
    mentions: [],
    sender,
    sequence,
    threadRootMessageId: undefined,
    updatedAt: new Date(NOW).toISOString(),
    version: 1,
    workspaceId: WORKSPACE,
    ...extra,
  }
}

const owner = (id: string) => ({ kind: 'user' as const, userId: id })
const agentSender = (id: string) => ({ kind: 'agent' as const, agentId: id })

function countedMessage(
  channelId: string,
  sequence: number,
  sender: OpenedMessage['sender'],
  bodyText: string | undefined,
  extra: Partial<MessageFields> = {}
): OpenedMessage {
  return countedObject(messageFields(channelId, sequence, sender, bodyText, extra)) as OpenedMessage
}

function directPage(channelId: string, ownerUserId: string): OpenedMessage[] {
  const messages: OpenedMessage[] = []
  for (let sequence = 1; sequence <= 20; sequence += 1) {
    if (sequence === 1) {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), 'Old', {
          createdAt: new Date(NOW - 2 * DAY).toISOString(),
        })
      )
    } else if (sequence === 2) {
      messages.push(countedMessage(channelId, sequence, owner('someone-else'), 'Coworker'))
    } else if (sequence === 3 || sequence === 14 || sequence === 20) {
      messages.push(countedMessage(channelId, sequence, agentSender('octy'), `Answer ${sequence}`))
    } else if (sequence === 4) {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), 'Deleted', { deleted: true })
      )
    } else if (sequence === 5) {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), 'Thread', {
          threadRootMessageId: `${channelId}-m2`,
        })
      )
    } else if (sequence === 6) {
      messages.push(countedMessage(channelId, sequence, owner(ownerUserId), '  '))
    } else if (sequence === 7) {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), 'Mirrored', {
          externalSessionRef: 'external-agent:11111111-2222-3333-4444-555555555555',
        })
      )
    } else if (sequence === 17) {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), '', {
          artifactIds: ['art-1'],
        })
      )
    } else if (sequence === 19) {
      messages.push(countedMessage(channelId, sequence, owner(ownerUserId), 'New direct message'))
    } else {
      messages.push(
        countedMessage(channelId, sequence, owner(ownerUserId), `History ${sequence}`, {
          createdAt: new Date(NOW - 2 * DAY).toISOString(),
        })
      )
    }
  }
  return countedArray(messages)
}

function groupPage(channelId: string): OpenedMessage[] {
  const messages: OpenedMessage[] = []
  for (let sequence = 1; sequence <= 20; sequence += 1) {
    const sender =
      sequence % 5 === 0
        ? agentSender(sequence % 10 === 0 ? 'linked-0' : 'octy')
        : sequence % 3 === 0
          ? owner('usr-2')
          : owner('usr')
    const extra: Partial<MessageFields> =
      sequence === 4
        ? { deleted: true }
        : sequence === 7
          ? { threadRootMessageId: `${channelId}-m2` }
          : sequence === 9
            ? { bodyText: '  ' }
            : {}
    messages.push(
      countedMessage(
        channelId,
        sequence,
        sender,
        extra.bodyText === '  ' ? '  ' : `Group history ${sequence}`,
        extra
      )
    )
  }
  return countedArray(messages)
}

function groupTurn(
  id: string,
  channelId: string,
  triggerMessageId: string,
  agentId: string,
  addresserUserId = 'usr'
): ApiAddressedTurn {
  return countedObject({
    id,
    causalId: `turn:${triggerMessageId}:${agentId}:1`,
    channelId,
    triggerMessageId,
    agentId,
    addressedLabel: `wrk:${agentId}`,
    addresserUserId,
    dispatchRevision: 1,
    parentTurnId: null,
    depth: 1,
    budget: { maxDepth: 4, maxTurns: 16 },
    state: 'dispatching',
    dispatched: true,
    leadTurnIntentId: null,
    responseMessageId: null,
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  }) as ApiAddressedTurn
}

function link(agentId: string, over: Partial<ApiExternalAgentLink> = {}): ApiExternalAgentLink {
  return countedObject({
    agentId,
    provider: 'grok_bot' as const,
    state: 'ready' as const,
    webhookSet: true,
    checkFailure: null,
    reportedName: null,
    capabilities: {
      sharedContext: true,
      progress: false,
      cancel: false,
      multipleAgents: true,
      replyNeedsApproval: false,
      inbound: 'device_webhook' as const,
    },
    ...over,
  }) as ApiExternalAgentLink
}

type CarrierFixtureOptions = {
  links?: number
  directPerLink?: number
  groups?: number
  turnsPerGroup?: number
  triggersPerGroup?: number
  held?: number
  fillChannels?: number
  fillAgents?: number
}

function makeCarrierFixture(options: CarrierFixtureOptions = {}) {
  const {
    links: linkCount = 32,
    directPerLink = 2,
    groups: groupCount = 8,
    turnsPerGroup = 12,
    triggersPerGroup = 4,
    held: heldCount = 32,
    fillChannels = 600,
    fillAgents = 256,
  } = options

  const agents: AgentSummary[] = []
  for (let index = 0; index < fillAgents; index += 1) {
    agents.push(
      countedObject({
        id: `filler-agent-${index}`,
        name: `Filler ${index}`,
        external: undefined,
      }) as unknown as AgentSummary
    )
  }
  for (let index = 0; index < linkCount; index += 1) {
    agents.push(
      countedObject({
        id: `linked-${index}`,
        name: `Linked ${index}`,
        external: { provider: 'grok_bot', state: 'ready', ownerUserId: `usr-${index % 4}` },
      }) as unknown as AgentSummary
    )
  }

  const links: ApiExternalAgentLink[] = Array.from({ length: linkCount }, (_, index) =>
    link(`linked-${index}`)
  )

  const channels: ChannelSummary[] = []
  const messages = new Map<string, readonly OpenedMessage[]>()
  const deliveries = new Map<string, { messageId: string; state: 'sent' }[]>()
  const kinds = new Map<string, 'direct_agent' | 'group'>()

  for (let index = 0; index < fillChannels; index += 1) {
    const workspaceId = index % 5 === 0 ? 'other-workspace' : WORKSPACE
    channels.push(
      countedObject({
        id: `filler-channel-${index}`,
        kind: index % 9 === 0 ? 'group' : 'direct_agent',
        agentId: index % 9 === 0 ? undefined : `unlinked-${index}`,
        lifecycleState: index % 7 === 0 ? 'archived' : 'active',
        workspaceId,
        title: `Filler ${index}`,
        participants: [],
      }) as unknown as ChannelSummary
    )
  }

  for (let index = 0; index < linkCount; index += 1) {
    for (let chatIndex = 0; chatIndex < directPerLink; chatIndex += 1) {
      const channelId = `dm-${index}-${chatIndex}`
      channels.push(
        countedObject({
          id: channelId,
          kind: 'direct_agent' as const,
          agentId: `linked-${index}`,
          lifecycleState: 'active' as const,
          workspaceId: WORKSPACE,
        }) as unknown as ChannelSummary
      )
      kinds.set(channelId, 'direct_agent')
      messages.set(channelId, directPage(channelId, `usr-${index % 4}`))
      deliveries.set(channelId, [])
    }
  }

  const groupTurns = new Map<string, readonly ApiAddressedTurn[]>()
  const triggers = new Map<string, OpenedMessage>()
  const groupPages = new Map<string, readonly OpenedMessage[]>()
  const standing = countedObject({
    standing: {
      channelId: 'grp',
      members: countedArray([
        countedObject({ inForce: true, joinedSequence: 1, participant: owner('usr') }),
      ]),
    },
  })

  for (let groupIndex = 0; groupIndex < groupCount; groupIndex += 1) {
    const channelId = `grp-${groupIndex}`
    const participants: unknown[] = []
    for (let index = 0; index < 8; index += 1) {
      participants.push(countedObject({ kind: 'user', userId: `usr-${index}` }))
    }
    for (let index = 0; index < 12; index += 1) {
      const agentIndex = (groupIndex * 3 + index) % linkCount
      participants.push(countedObject({ kind: 'agent', agentId: `linked-${agentIndex}` }))
    }
    channels.push(
      countedObject({
        id: channelId,
        kind: 'group' as const,
        lifecycleState: 'active' as const,
        workspaceId: WORKSPACE,
        title: `Group ${groupIndex}`,
        unopened: false,
        participants: countedArray(participants),
      }) as unknown as ChannelSummary
    )
    kinds.set(channelId, 'group')
    groupPages.set(channelId, groupPage(channelId))
    const turns: ApiAddressedTurn[] = []
    const perTrigger = Math.max(1, Math.ceil(turnsPerGroup / triggersPerGroup))
    for (let triggerIndex = 0; triggerIndex < triggersPerGroup; triggerIndex += 1) {
      const triggerId = `${channelId}-trigger-${triggerIndex}`
      triggers.set(
        triggerId,
        countedMessage(channelId, 21 + triggerIndex, owner('usr'), `Question ${triggerIndex}`)
      )
      for (
        let turnIndex = 0;
        turnIndex < perTrigger && turns.length < turnsPerGroup;
        turnIndex += 1
      ) {
        const ordinal = turns.length
        const agentIndex = (groupIndex * 3 + turnIndex) % linkCount
        turns.push(
          groupTurn(
            `${channelId}-turn-${ordinal}`,
            channelId,
            triggerId,
            `linked-${agentIndex}`,
            `usr-${groupIndex % 4}`
          )
        )
      }
    }
    groupTurns.set(channelId, countedArray(turns))
  }

  const held: Array<{
    relayReplyId: string
    agentId: string
    messageId: string
    replyId: string
    text: string
  }> = Array.from({ length: heldCount }, (_, index) => ({
    relayReplyId: `reply-${index}`,
    agentId: `linked-${index % linkCount}`,
    messageId: `dm-${index % linkCount}-0-m19`,
    replyId: `reply-id-${index}`,
    text: `Held reply ${index}`,
  }))

  const artifacts = countedArray([
    countedObject({
      unopened: false,
      filename: 'report.pdf',
      owner: owner('usr-0'),
      mediaType: 'application/pdf',
      sizeBytes: 42,
      provenance: { url: 'https://files.example/report.pdf' },
      location: { reference: '/tmp/report.pdf' },
    }),
    countedObject({
      unopened: true,
      filename: 'hidden.txt',
      owner: owner('usr-0'),
      mediaType: 'text/plain',
      sizeBytes: 10,
      provenance: {},
      location: { reference: '/tmp/hidden.txt' },
    }),
  ])

  let activityListener: (() => void) | undefined
  const fixture = {
    agents: countedArray(agents),
    links: countedArray(links),
    channels: countedArray(channels),
    messages,
    deliveries,
    kinds,
    groupTurns,
    groupPages,
    triggers,
    held,
    artifacts: artifacts as unknown as readonly never[],
    latest: new Map<string, number>(),
    activity: 1,
    deliveredCount: 0,
    groupDeliveredCount: 0,
    deliveredPayloads: [] as unknown[],
    groupPayloads: [] as unknown[],
    posted: [] as string[],
    opened: 0,
    wake: () => activityListener?.(),
    updateDirect(channelId: string, sequence: number, text: string) {
      const existing = messages.get(channelId) ?? []
      const next = countedArray([
        ...existing,
        countedMessage(channelId, sequence, owner('usr-0'), text),
      ])
      messages.set(channelId, next)
      fixture.latest.set(channelId, sequence)
    },
    connectNew() {
      const agentIndex = linkCount + fixture.opened
      fixture.opened += 1
      const agent = countedObject({
        id: `linked-${agentIndex}`,
        name: `Linked ${agentIndex}`,
        external: { provider: 'grok_bot', state: 'ready', ownerUserId: 'usr-0' },
      }) as unknown as AgentSummary
      fixture.agents = countedArray([...fixture.agents, agent])
      const newLink = link(`linked-${agentIndex}`)
      fixture.links = countedArray([...fixture.links, newLink])
      const channelId = `dm-${agentIndex}-0`
      const newChannel = countedObject({
        id: channelId,
        kind: 'direct_agent' as const,
        agentId: `linked-${agentIndex}`,
        lifecycleState: 'active' as const,
        workspaceId: WORKSPACE,
      }) as unknown as ChannelSummary
      fixture.channels = countedArray([...fixture.channels, newChannel])
      kinds.set(channelId, 'direct_agent')
      messages.set(channelId, directPage(channelId, 'usr-0'))
      deliveries.set(channelId, [])
    },
  }

  const client = {
    signedInExternalAgentLinks: async () => {
      const current = fixture.links
      counts.arrayScans += current.length
      return current
    },
    listChannels: async () => fixture.channels,
    listMessages: async (_workspace: string, channelId: string) => ({
      messages: groupPages.get(channelId) ?? messages.get(channelId) ?? [],
    }),
    channelExternalDeliveries: async (_workspace: string, channelId: string) => ({
      deliveries: deliveries.get(channelId) ?? [],
    }),
    deliverExternalAgentMessage: async (_workspace: string, input: Record<string, unknown>) => {
      fixture.deliveredCount += 1
      fixture.deliveredPayloads.push(input)
      const channelId = input.channelId as string
      const list = deliveries.get(channelId)
      if (list) list.push({ messageId: input.messageId as string, state: 'sent' })
      return { messageId: input.messageId, state: 'queued', failureCode: null, late: false }
    },
    heldExternalAgentReplies: async () => {
      const current = fixture.held
      fixture.held = []
      return current
    },
    postExternalAgentReply: async (
      _workspace: string,
      entry: { relayReplyId: string; agentId: string }
    ) => {
      fixture.posted.push(entry.relayReplyId)
      return {}
    },
    dropExternalAgentReply: async () => undefined,
    listAddressedTurns: async (
      _workspace: string,
      channelId: string,
      opts?: { after?: string }
    ) => {
      const all = groupTurns.get(channelId) ?? []
      if (!opts?.after) return { nextAfter: null, turns: all }
      let index = -1
      for (let i = 0; i < all.length; i += 1) {
        if ((all[i] as ApiAddressedTurn).id === opts.after) {
          index = i
          break
        }
      }
      const rest: ApiAddressedTurn[] = []
      for (let i = index + 1; i < all.length; i += 1) rest.push(all[i] as ApiAddressedTurn)
      return { nextAfter: null, turns: rest }
    },
    cancelAddressedTurn: async () => ({}),
    getMessage: async (_workspace: string, id: string) => ({ message: triggers.get(id) }),
    getGroupStanding: async () => standing,
    deliverExternalAgentGroupMessage: async (
      _workspace: string,
      input: Record<string, unknown>
    ) => {
      fixture.groupDeliveredCount += 1
      fixture.groupPayloads.push(input)
      return {}
    },
    listArtifactsByIds: async () => fixture.artifacts,
  }

  const carrierOptions = () => ({
    client: client as never,
    workspaceId: WORKSPACE,
    channels: () => fixture.channels as never,
    agents: () => fixture.agents as never,
    latestSequence: (channelId: string) => fixture.latest.get(channelId),
    activity: () => fixture.activity,
    subscribeActivity: (listener: () => void) => {
      activityListener = listener
      return () => {
        if (activityListener === listener) activityListener = undefined
      }
    },
    now: () => NOW,
  })

  return { fixture, client, carrierOptions }
}

function interceptCarrierTimers() {
  const originalSetTimeout = globalThis.setTimeout
  let onPassDone: (() => void) | undefined
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === 60_000) {
      const resolve = onPassDone
      onPassDone = undefined
      resolve?.()
      return 0 as unknown as ReturnType<typeof setTimeout>
    }
    return originalSetTimeout(handler as never, timeout, ...(args as never[]))
  }) as unknown as typeof setTimeout
  return {
    nextPass() {
      return new Promise<void>((resolve) => {
        onPassDone = resolve
      })
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout
    },
  }
}

const quantile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((one, two) => one - two)
  const index = Math.min(sorted.length - 1, Math.round(fraction * (sorted.length - 1)))
  return sorted[index]!
}

const summarize = (samples: readonly number[]) => ({
  median: quantile(samples.slice(1), 0.5),
  p95: quantile(samples.slice(1), 0.95),
})

describe('external-agent carrier large fixture', () => {
  test('mount, unchanged refresh, update, selection and connect stay linear and equivalent', async () => {
    const timers = interceptCarrierTimers()
    try {
      const fixtureOptions = {
        links: 32,
        directPerLink: 2,
        groups: 8,
        turnsPerGroup: 12,
        triggersPerGroup: 4,
        held: 32,
        fillChannels: 600,
        fillAgents: 256,
      }
      const { fixture, carrierOptions } = makeCarrierFixture(fixtureOptions)

      resetCounts()
      const release = instrument()
      let mountCounts: Counts
      let stop: (() => void) | undefined
      let mountMs: number
      try {
        const ready = timers.nextPass()
        const started = performance.now()
        stop = startExternalAgentCarrier(carrierOptions() as never)
        await ready
        mountMs = performance.now() - started
        mountCounts = snapshotCounts()
      } finally {
        release()
      }

      expect(fixture.deliveredCount).toBe(32 * 2 * 2)
      expect(fixture.groupDeliveredCount).toBe(8 * 12)
      expect(fixture.posted).toHaveLength(32)
      const directPayload = fixture.deliveredPayloads.find(
        (entry) => (entry as { channelId: string }).channelId === 'dm-0-0'
      ) as {
        history: { role: string; text: string }[]
        attachments?: unknown[]
      }
      expect(directPayload.history.map((entry) => entry.text)).toEqual([
        'Old',
        'Coworker',
        'Answer 3',
        'Mirrored',
        'History 8',
        'History 9',
        'History 10',
        'History 11',
        'History 12',
        'History 13',
        'Answer 14',
        'History 15',
        'History 16',
      ])
      expect(directPayload.attachments?.[0]).toMatchObject({
        name: 'report.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 42,
        reference: 'https://files.example/report.pdf',
      })
      const groupPayload = fixture.groupPayloads[0] as {
        group: { participants: string[]; addressed: string[] }
        history: { author?: string; text: string }[]
      }
      expect(groupPayload.group.addressed).toHaveLength(3)
      expect(groupPayload.group.participants.length).toBeGreaterThan(0)
      expect(groupPayload.history[0]?.author).toBeDefined()

      // Unchanged refresh: no message or answer is read again, and no page is projected.
      resetCounts()
      const refreshRelease = instrument()
      let unchangedCounts: Counts
      let unchangedMs: number
      try {
        const ready = timers.nextPass()
        const started = performance.now()
        fixture.wake()
        await ready
        unchangedMs = performance.now() - started
        unchangedCounts = snapshotCounts()
      } finally {
        refreshRelease()
      }
      expect(fixture.deliveredCount).toBe(32 * 2 * 2)
      expect(fixture.groupDeliveredCount).toBe(8 * 12)
      expect(unchangedCounts.parses).toBe(0)
      expect(unchangedCounts.trims).toBe(0)

      // Update: one new direct message is read once without rescanning every other chat's page.
      fixture.updateDirect('dm-0-0', 21, 'Only this one is new')
      resetCounts()
      const updateRelease = instrument()
      let updateCounts: Counts
      let updateMs: number
      try {
        const ready = timers.nextPass()
        const started = performance.now()
        fixture.wake()
        await ready
        updateMs = performance.now() - started
        updateCounts = snapshotCounts()
      } finally {
        updateRelease()
      }
      expect(fixture.deliveredCount).toBe(32 * 2 * 2 + 1)
      const last = fixture.deliveredPayloads.at(-1) as { text: string; history: unknown[] }
      expect(last.text).toBe('Only this one is new')
      expect(last.history.length).toBeGreaterThan(0)

      // Connect: appending a link, its agent and its chat makes the new link deliver.
      fixture.connectNew()
      resetCounts()
      const connectRelease = instrument()
      let connectCounts: Counts
      let connectMs: number
      try {
        const ready = timers.nextPass()
        const started = performance.now()
        fixture.wake()
        await ready
        connectMs = performance.now() - started
        connectCounts = snapshotCounts()
      } finally {
        connectRelease()
      }
      expect(fixture.deliveredCount).toBe(32 * 2 * 2 + 1 + 2)

      // Group selection: a large group's turns choose only the turns addressed to linked agents.
      const selection = makeCarrierFixture({
        links: 8,
        directPerLink: 0,
        groups: 1,
        turnsPerGroup: 160,
        triggersPerGroup: 40,
        held: 0,
        fillChannels: 0,
        fillAgents: 8,
      })
      const selectionReady = timers.nextPass()
      resetCounts()
      const selectionRelease = instrument()
      let selectionCounts: Counts
      let selectionMs: number
      let selectionStop: (() => void) | undefined
      try {
        const started = performance.now()
        selectionStop = startExternalAgentCarrier(selection.carrierOptions() as never)
        await selectionReady
        selectionMs = performance.now() - started
        selectionCounts = snapshotCounts()
      } finally {
        selectionRelease()
      }
      expect(selection.fixture.groupDeliveredCount).toBe(160)
      selectionStop?.()

      const summary = {
        mount: { ms: mountMs, counts: mountCounts },
        unchanged: { ms: unchangedMs, counts: unchangedCounts },
        update: { ms: updateMs, counts: updateCounts },
        connect: { ms: connectMs, counts: connectCounts },
        selection: { ms: selectionMs, counts: selectionCounts },
      }
      if (process.env.ADEA_PERF_REPORT) console.log(JSON.stringify(summary, null, 2))
      stop?.()
      expect(mountCounts.fieldReads).toBeLessThan(60_000)
      expect(mountCounts.indexReads).toBeLessThan(10_000)
      expect(mountCounts.arrayAllocs).toBeLessThan(350)
      expect(mountCounts.arrayScans).toBeLessThan(2_000)
      expect(mountCounts.trims).toBeLessThan(4_500)
      expect(mountCounts.parses).toBeLessThan(900)
      expect(mountCounts.maps).toBeLessThan(120)
      expect(unchangedCounts.fieldReads).toBeLessThan(600)
      expect(unchangedCounts.indexReads).toBeLessThan(100)
      expect(unchangedCounts.arrayAllocs).toBe(0)
      expect(unchangedCounts.arrayScans).toBeLessThan(64)
      expect(unchangedCounts.maps).toBe(0)
      expect(updateCounts.fieldReads).toBeLessThan(1_000)
      expect(updateCounts.indexReads).toBeLessThan(150)
      expect(updateCounts.arrayAllocs).toBe(0)
      expect(updateCounts.parses).toBeLessThan(20)
      expect(updateCounts.trims).toBeLessThan(60)
      expect(updateCounts.maps).toBeLessThan(4)
      expect(connectCounts.fieldReads).toBeLessThan(5_000)
      expect(connectCounts.indexReads).toBeLessThan(2_000)
      expect(connectCounts.arrayAllocs).toBe(0)
      expect(connectCounts.parses).toBeLessThan(20)
      expect(connectCounts.trims).toBeLessThan(60)
      expect(connectCounts.maps).toBeLessThan(8)
      expect(selectionCounts.fieldReads).toBeLessThan(50_000)
      expect(selectionCounts.indexReads).toBeLessThan(6_000)
      expect(selectionCounts.arrayAllocs).toBeLessThan(550)
      expect(selectionCounts.arrayScans).toBeLessThan(3_500)
      expect(selectionCounts.parses).toBeLessThan(200)
      expect(selectionCounts.maps).toBeLessThan(24)
    } finally {
      timers.restore()
    }
  }, 20_000)

  test('warm median and p95 across mount, unchanged refresh, update, selection and connect', async () => {
    const timers = interceptCarrierTimers()
    counting = false
    try {
      const samples = 21
      const mountMs: number[] = []
      const unchangedMs: number[] = []
      const updateMs: number[] = []
      const connectMs: number[] = []
      const selectionMs: number[] = []
      const small = {
        links: 24,
        directPerLink: 2,
        groups: 6,
        turnsPerGroup: 12,
        triggersPerGroup: 4,
        held: 24,
        fillChannels: 400,
        fillAgents: 200,
      }

      for (let sample = 0; sample < samples; sample += 1) {
        const part = makeCarrierFixture(small)
        const ready = timers.nextPass()
        const started = performance.now()
        const stop = startExternalAgentCarrier(part.carrierOptions() as never)
        await ready
        mountMs.push(performance.now() - started)
        if (sample === 0) {
          // Reuse this carrier for the cheap unchanged/update/connect samples below.
          for (let round = 0; round < samples; round += 1) {
            const next = timers.nextPass()
            const at = performance.now()
            part.fixture.wake()
            await next
            unchangedMs.push(performance.now() - at)

            const channelId = `dm-${round % 24}-1`
            part.fixture.updateDirect(channelId, 21 + round, `Update ${round}`)
            const updateReady = timers.nextPass()
            const updateStarted = performance.now()
            part.fixture.wake()
            await updateReady
            updateMs.push(performance.now() - updateStarted)

            part.fixture.connectNew()
            const connectReady = timers.nextPass()
            const connectStarted = performance.now()
            part.fixture.wake()
            await connectReady
            connectMs.push(performance.now() - connectStarted)
          }
        }
        stop()
      }

      for (let sample = 0; sample < samples; sample += 1) {
        const selection = makeCarrierFixture({
          links: 8,
          directPerLink: 0,
          groups: 1,
          turnsPerGroup: 160,
          triggersPerGroup: 40,
          held: 0,
          fillChannels: 0,
          fillAgents: 8,
        })
        const ready = timers.nextPass()
        const started = performance.now()
        const stop = startExternalAgentCarrier(selection.carrierOptions() as never)
        await ready
        selectionMs.push(performance.now() - started)
        stop()
      }

      const summary = {
        mount: summarize(mountMs),
        unchanged: summarize(unchangedMs),
        update: summarize(updateMs),
        connect: summarize(connectMs),
        selection: summarize(selectionMs),
      }
      if (process.env.ADEA_PERF_REPORT) console.log(JSON.stringify(summary, null, 2))
      expect(summary.mount.median).toBeLessThan(100)
      expect(summary.unchanged.p95).toBeLessThan(20)
      expect(summary.update.p95).toBeLessThan(30)
      expect(summary.connect.p95).toBeLessThan(40)
      expect(summary.selection.p95).toBeLessThan(50)
    } finally {
      counting = true
      timers.restore()
    }
  }, 20_000)

  test('projection helpers keep order and read each page once', () => {
    const page: OpenedMessage[] = []
    for (let sequence = 1; sequence <= 100; sequence += 1) {
      const sender =
        sequence % 4 === 0
          ? agentSender('octy')
          : sequence % 3 === 0
            ? owner('usr-2')
            : owner('usr')
      const body =
        sequence % 7 === 0 ? undefined : sequence % 11 === 0 ? '  ' : `Message ${sequence}`
      page.push(
        countedMessage('chn', sequence, sender, body, {
          deleted: sequence % 13 === 0,
          threadRootMessageId: sequence % 17 === 0 ? 'chn-m1' : undefined,
        })
      )
    }
    const handedOut = new Map([
      ['chn-m10', 'sent'],
      ['chn-m15', 'queued'],
    ])
    const countedPage = countedArray(page)
    resetCounts()
    const release = instrument()
    let toDeliver: readonly OpenedMessage[]
    let history: ReturnType<typeof historyBefore>
    try {
      toDeliver = messagesToDeliver(countedPage, handedOut, NOW, 'usr')
      history = historyBefore(countedPage, countedPage[89]!)
    } finally {
      release()
    }
    const before = snapshotCounts()
    expect(toDeliver.map((entry) => entry.sequence)).toContain(5)
    expect(history.map((entry) => entry.text)).not.toContain('Message 11')
    expect(before.trims).toBeLessThanOrEqual(120)
    expect(before.parses).toBeLessThanOrEqual(100)
    expect(before.fieldReads).toBeLessThan(1_500)
  })
})

function makeReplyLink(
  state: 'pending' | 'ready',
  checkFailure: string | null = null
): ApiExternalAgentLink {
  const fields = {
    agentId: 'agent-dot',
    provider: 'openai_dot' as const,
    state,
    webhookSet: true,
    checkFailure,
    reportedName: null,
    capabilities: {
      sharedContext: true,
      progress: false,
      cancel: false,
      multipleAgents: true,
      replyNeedsApproval: true,
      inbound: 'mcp_events' as const,
    },
  }
  return countedObject(fields) as ApiExternalAgentLink
}

describe('external-agent connect dialog polling', () => {
  let dispose: (() => void) | undefined
  const originalSetTimeout = globalThis.setTimeout
  let poll: (() => void) | undefined

  beforeEach(() => {
    document.body.innerHTML = ''
    poll = undefined
    globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 3_000) {
        poll = handler as () => void
        return 0 as unknown as ReturnType<typeof setTimeout>
      }
      return originalSetTimeout(handler as never, timeout, ...(args as never[]))
    }) as unknown as typeof setTimeout
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
    globalThis.setTimeout = originalSetTimeout
  })

  test('unchanged link polls do not re-fetch sharing or re-render the status, while a change does', async () => {
    const service = {
      linkCalls: 0,
      fileSharingCalls: 0,
      connect: async () => ({
        agent: {
          id: 'agent-dot',
          name: 'My dot',
          createdAt: '2026-12-14T00:00:00.000Z',
          lifecycleState: 'active',
          presentationMetadata: {},
          profile: { id: 'octy', state: 'available', version: '1' },
          runsLeadTurns: true,
          keepsMemory: false,
          updatedAt: '2026-12-14T00:00:00.000Z',
          workspaceId: WORKSPACE,
        },
        link: makeReplyLink('pending'),
        connector: { url: 'https://adea.test/mcp', token: 'xat_key' },
      }),
      saveWebhook: async () => makeReplyLink('pending'),
      link: async () => {
        service.linkCalls += 1
        return makeReplyLink('pending')
      },
      ping: async () => makeReplyLink('ready'),
      connector: async () => ({ url: 'https://adea.test/mcp', token: 'xat_key' }),
      renewConnector: async () => ({ url: 'https://adea.test/mcp', token: 'xat_key' }),
      fileSharing: async () => {
        service.fileSharingCalls += 1
        return true
      },
      setFileSharing: async () => true,
      remove: async () => ({}),
    }

    const root = document.createElement('div')
    document.body.append(root)
    const started = performance.now()
    dispose = render(
      () => (
        <ExternalAgentConnectDialog
          open
          service={service as never}
          provider="openai_dot"
          onClose={() => undefined}
          onConnected={() => undefined}
          onOpenChat={() => undefined}
        />
      ),
      root
    )
    await until(() => button('Manual setup') !== undefined, 'the setup')
    const mountMs = performance.now() - started
    let dotFormats = 0
    let grokFormats = 0
    const dotUrl = {
      toString: () => {
        dotFormats += 1
        return 'https://adea.test/mcp'
      },
    } as unknown as string
    const grokUrl = {
      toString: () => {
        grokFormats += 1
        return 'https://adea.test/mcp'
      },
    } as unknown as string
    expect(dotSetupPrompt(dotUrl)).toBe(dotSetupPrompt(dotUrl))
    expect(grokSetupPrompt(grokUrl)).toBe(grokSetupPrompt(grokUrl))

    button('Check connection')!.click()
    await until(() => button('Open chat') !== undefined, 'the check')
    expect(service.fileSharingCalls).toBe(1)
    const openChat = button('Open chat')!
    const status = openChat.closest('[role="dialog"]')!.querySelector('[role="status"]')!
    expect(status.textContent).toContain('Waiting for the dot')

    let refreshMutations = 0
    const observer = new MutationObserver((records) => {
      refreshMutations += records.length
    })
    observer.observe(document.body, { childList: true, characterData: true, subtree: true })
    const linkReadsBefore = counts.fieldReads
    const refreshStarted = performance.now()
    for (let round = 0; round < 5; round += 1) {
      const calls = service.linkCalls
      const current = poll!
      current()
      await until(() => service.linkCalls === calls + 1, 'the link poll')
      await promisesSettled()
      expect(poll).not.toBe(current)
    }
    const refreshMs = performance.now() - refreshStarted
    refreshMutations += observer.takeRecords().length
    observer.disconnect()
    const refreshReads = counts.fieldReads - linkReadsBefore
    expect(button('Open chat')).toBe(openChat)
    expect(status.textContent).toContain('Waiting for the dot')

    // A changed link still reaches the same status and buttons.
    service.link = async () => {
      service.linkCalls += 1
      return makeReplyLink('ready')
    }
    let updateMutations = 0
    const observerUpdate = new MutationObserver((records) => {
      updateMutations += records.length
    })
    observerUpdate.observe(document.body, { childList: true, characterData: true, subtree: true })
    const updateStarted = performance.now()
    poll!()
    await until(() => status.textContent!.includes('Connected.'), 'the answer in the same status')
    const updateMs = performance.now() - updateStarted
    updateMutations += observerUpdate.takeRecords().length
    observerUpdate.disconnect()
    const summary = {
      mountMs,
      refreshMs,
      refreshMutations,
      refreshReads,
      fileSharingCalls: service.fileSharingCalls,
      updateMs,
      updateMutations,
    }
    if (process.env.ADEA_PERF_REPORT) console.log(JSON.stringify(summary, null, 2))
    expect(dotFormats).toBe(1)
    expect(grokFormats).toBe(1)
    expect(service.fileSharingCalls).toBeLessThanOrEqual(2)
    expect(refreshMutations).toBe(0)
    expect(refreshReads).toBeLessThanOrEqual(35)
    expect(updateMutations).toBeGreaterThan(0)
    expect(button('Open chat')).toBe(openChat)
  })
})

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent?.trim() === label
  )
