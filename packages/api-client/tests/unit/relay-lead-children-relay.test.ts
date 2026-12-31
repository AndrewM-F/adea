// A machine seals a turn's job titles afresh on every children read, so the seal's new nonce must
// not make an unchanged page look changed and relay it again (Adea Tasks would seal the same titles
// for every child on every poll).
import { expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '../../src/lead-turns'
import { leadJobTaskIdFor } from '../../src/client/sealed-names'
import { createRelayContent } from '../../src/relay-content'
import type { JobTitles } from '../../src/relay-lead-job-titles'
import { createRelayLeadTurn } from '../../src/relay-lead-turn'

const workspaceId = `wsp_${'0'.repeat(26)}`
const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
const messageId = 'message-1'
const dispatchId = 'dispatch_' + 'a'.repeat(32)
const start = Date.parse('2026-10-31T10:00:00.000Z')

const running: ApiLeadTurnStatus = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId,
  state: 'running',
  availability: 'available',
  dispatchId,
  executionId: 'exe',
  attemptId: 'att',
  runtimeSessionId: 'ses',
}

const delegationId = (index: number) => `dlg_${String(index).padStart(26, '0')}`

const child = (index: number, state: ApiLeadTurnChild['state'] = 'running'): ApiLeadTurnChild => ({
  delegationId: delegationId(index),
  childExecutionId: `cex_${index}`,
  role: 'worker',
  state,
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-10-31T10:00:00.000Z',
  updatedAt: '2026-10-31T10:00:01.000Z',
  revision: index,
})

async function setup() {
  const raw = await generateContentKey(3)
  const key = await importContentKey(raw.ckv, raw.raw)
  const content = createRelayContent({
    session: { contentKeys: async () => [key] } as never,
    workspaceId,
  })
  let clock = start
  let records: string[] = []
  let machineReads = 0
  let openCalls = 0
  let sealCalls = 0
  let children = [child(0), child(1), child(2), child(3)]
  let machineTitles: Record<string, string> = Object.fromEntries(
    children.map((entry, index) => [entry.delegationId, `Title canary ${index}`])
  )
  let sealOverride: Record<string, unknown> | undefined
  let openOverride: ((text: string) => string) | undefined

  const jobTitles: JobTitles = {
    sealer: async () => async (recordId, field, text) => {
      sealCalls += 1
      return JSON.stringify(await content.sealRecord(recordId, field, text))
    },
    open: async (id, field, seal) => {
      openCalls += 1
      const text = await content.openField(id, field, seal)
      return openOverride ? openOverride(text) : text
    },
  }

  const lead = {
    children: async () => {
      machineReads += 1
      // A fresh seal each read: same titles, new random nonce and ciphertext.
      const jobTitlesSeal =
        sealOverride ??
        (Object.keys(machineTitles).length > 0
          ? await sealContent(
              key,
              { workspaceId, messageId, field: 'job-titles' },
              JSON.stringify(machineTitles)
            )
          : undefined)
      return {
        data: {
          children,
          totalChildren: children.length,
          complete: true,
          ...(jobTitlesSeal ? { jobTitles: jobTitlesSeal } : {}),
        },
        answer: { operation: 'pi-durable.lead.children', result: {}, plaintext: 'p' },
      }
    },
  }

  const turns = createRelayLeadTurn({
    workspaceId,
    lead: lead as never,
    jobTitles,
    now: () => new Date(clock),
    request: async <T>(_path: string, init: RequestInit) => {
      records.push(String(init.body ?? ''))
      return {
        leadTurn: { ...running, observedAt: new Date(clock).toISOString() },
        childObservations: {
          availability: 'available',
          children,
          totalChildren: children.length,
          complete: true,
        },
      } as T
    },
  })

  return {
    turns,
    key,
    content,
    records: () => records,
    openCalls: () => openCalls,
    sealCalls: () => sealCalls,
    machineReads: () => machineReads,
    advance: (ms: number) => {
      clock += ms
    },
    setChildren: (next: ApiLeadTurnChild[]) => {
      children = next
    },
    setTitles: (next: Record<string, string>) => {
      machineTitles = next
    },
    setSealOverride: (next: Record<string, unknown> | undefined) => {
      sealOverride = next
    },
    setOpenOverride: (next: ((text: string) => string) | undefined) => {
      openOverride = next
    },
  }
}

test('unchanged children with a fresh title seal are relayed once and never re-sealed per poll', async () => {
  const w = await setup()
  const shownTitles = () =>
    w.turns
      .children(intentId, running, { limit: 50 })
      .then((answer) =>
        answer.childObservations.availability === 'available'
          ? answer.childObservations.children.map((entry) => entry.title)
          : []
      )

  const first = await shownTitles()
  expect(first).toEqual(['Title canary 0', 'Title canary 1', 'Title canary 2', 'Title canary 3'])
  // Five more polls, each with a fresh seal (new nonce) and the same children and titles.
  for (let poll = 0; poll < 5; poll += 1) {
    w.advance(5_000)
    expect(await shownTitles()).toEqual(first)
  }
  expect(w.machineReads()).toBe(6)
  expect(w.records()).toHaveLength(1)
  // Each fresh seal still opens once (the client cannot know its titles without opening it), but
  // the titles are parsed and sealed for Adea's Tasks only for the one recorded page.
  expect(w.openCalls()).toBe(6)
  expect(w.sealCalls()).toBe(4 * 2)
  expect(w.records()[0]).not.toContain('Title canary')
  const taskIds = await Promise.all(
    Array.from({ length: 4 }, (_, index) => leadJobTaskIdFor(workspaceId, delegationId(index)))
  )
  const body = JSON.parse(w.records()[0]!) as {
    page: { limit: number }
    titles: Record<string, { title: string; objective: string }>
  }
  expect(body.page).toEqual({ limit: 50 })
  expect(Object.keys(body.titles).toSorted()).toEqual(
    Array.from({ length: 4 }, (_, index) => delegationId(index)).toSorted()
  )
  for (let index = 0; index < 4; index += 1) {
    const sealed = body.titles[delegationId(index)]!
    expect(sealed.title).toContain(`"messageId":"${taskIds[index]}"`)
    expect(sealed.title).toContain('"field":"task-title"')
    expect(sealed.objective).toContain('"field":"task-objective"')
    expect(sealed.title).not.toContain('Title canary')
  }

  // The unchanged observation still refreshes on Adea after the 30 s window.
  w.advance(10_000)
  expect(await shownTitles()).toEqual(first)
  expect(w.records()).toHaveLength(2)
  expect(w.sealCalls()).toBe(4 * 4)
})

test('changed titles or child state under a fresh seal are relayed, and malformed seals drop titles', async () => {
  const w = await setup()
  const read = async () => {
    const answer = await w.turns.children(intentId, running, { limit: 50 })
    return answer.childObservations.availability === 'available'
      ? {
          state: answer.childObservations.children[0]?.state,
          title: answer.childObservations.children[0]?.title,
        }
      : {}
  }

  expect(await read()).toEqual({ state: 'running', title: 'Title canary 0' })
  expect(w.records()).toHaveLength(1)

  // A title change in the machine's fresh seal is a changed page: Adea receives the new title.
  w.setTitles({ [delegationId(0)]: 'Title changed' })
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'running', title: 'Title changed' })
  expect(w.records()).toHaveLength(2)
  expect(w.records().at(-1)).not.toContain('Title changed')

  // A changed child state is relayed with the titles shown as before.
  w.setChildren([child(0, 'completed'), child(1), child(2), child(3)])
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: 'Title changed' })
  expect(w.records()).toHaveLength(3)

  // A valid seal bound to another message fails authentication: it opens and shows no title,
  // and the page (whose kept titles were non-empty) is relayed without the foreign canary.
  let opened = w.openCalls()
  const foreign = await sealContent(
    w.key,
    { workspaceId, messageId: 'message-2', field: 'job-titles' },
    JSON.stringify({ [delegationId(0)]: 'Foreign canary' })
  )
  w.setSealOverride(foreign)
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: undefined })
  expect(w.openCalls()).toBe(opened + 1)
  expect(w.records()).toHaveLength(4)
  expect(w.records().at(-1)).not.toContain('Foreign canary')

  // A tampered ciphertext is opened and refused the same way. While the visible page stays the
  // same (no titles), it is not relayed again; a changed page is, still without the canary.
  opened = w.openCalls()
  w.setSealOverride({
    ...foreign,
    ciphertext: `${foreign.ciphertext.slice(0, -1)}${foreign.ciphertext.endsWith('A') ? 'B' : 'A'}`,
  })
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: undefined })
  expect(w.openCalls()).toBe(opened + 1)
  expect(w.records()).toHaveLength(4)
  w.setChildren([child(0), child(1), child(2), child(3)])
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'running', title: undefined })
  expect(w.records()).toHaveLength(5)
  expect(w.records().at(-1)).not.toContain('Foreign canary')

  // A truncated seal is refused before opening, never showing a stale or forged title.
  opened = w.openCalls()
  w.setSealOverride({ ckv: 1, nonce: 'n' })
  w.setChildren([child(0, 'completed'), child(1), child(2), child(3)])
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: undefined })
  expect(w.openCalls()).toBe(opened)
  expect(w.records()).toHaveLength(6)

  // Randomized title payloads keep only string titles; a changed valid seal is relayed once with
  // the filtered map and the same map under a new seal is unchanged.
  let parsed = 0
  w.setOpenOverride((text) => {
    parsed += 1
    const source = JSON.parse(text) as Record<string, unknown>
    const mixed: Record<string, unknown> = { ...source }
    for (const [index, entry] of [null, 1, true, {}, []].entries()) mixed[`bad_${index}`] = entry
    return JSON.stringify(mixed)
  })
  w.setSealOverride(undefined)
  w.setTitles({ [delegationId(0)]: 'Randomized title' })
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: 'Randomized title' })
  expect(parsed).toBe(1)
  const count = w.records().length
  w.advance(5_000)
  expect(await read()).toEqual({ state: 'completed', title: 'Randomized title' })
  expect(parsed).toBe(2)
  expect(w.records()).toHaveLength(count)
})
