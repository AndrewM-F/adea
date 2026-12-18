import { describe, expect, test } from 'bun:test'
import type { AgentSummary, ProjectSummary } from '@adea-ai/types'

import { createRoot, createSignal, flush } from 'solid-js'
import { payerLabel } from '../../src/lead-payer'

import {
  modelChoiceId,
  newConversationAgents,
  newConversationProjects,
  newConversationTitle,
} from '../../src/new-conversation-model'
import {
  createNewConversationIntake,
  newConversationRequests,
  requestNewConversation,
  takeNewConversationRequest,
} from '../../src/new-conversation-intent'

const project = (id: string, sortOrder: number, lifecycleState = 'active') =>
  ({ id, name: id, sortOrder, lifecycleState }) as ProjectSummary
const agent = (id: string, overrides: Partial<AgentSummary> = {}) =>
  ({ id, lifecycleState: 'active', name: id, ...overrides }) as AgentSummary

describe('new conversation title', () => {
  test('is the first non-empty line of the first message, with spaces collapsed', () => {
    expect(newConversationTitle('\n  Plan   the next milestone \nwith details')).toBe(
      'Plan the next milestone'
    )
  })

  test('a long first line is shortened on a word boundary', () => {
    const title = newConversationTitle(
      'Review every open pull request in the adea repository and summarize what is blocked'
    )
    expect(title.length).toBeLessThanOrEqual(60)
    expect(title.endsWith('…')).toBe(true)
    expect(title).not.toContain('  ')
  })

  test('a blank message still gets a name', () => {
    expect(newConversationTitle('   ')).toBe('New conversation')
  })
})

describe('who a new conversation can be with', () => {
  test('active Agents only, the workspace lead first', () => {
    const list = newConversationAgents([
      agent('claude'),
      agent('archived', { lifecycleState: 'archived' }),
      agent('octy', { isWorkspaceLead: true }),
    ])
    expect(list.map(({ id }) => id)).toEqual(['octy', 'claude'])
  })
})

describe('model and project pills', () => {
  test('a model choice is one stable id', () => {
    expect(modelChoiceId({ connectionRef: 'mc_1', providerModel: 'sonnet' })).toBe('mc_1::sonnet')
  })

  test('a new conversation can start in an active project only, in project order', () => {
    const list = newConversationProjects([
      project('b', 2),
      project('archived', 0, 'archived'),
      project('a', 1),
    ])
    expect(list.map(({ id }) => id)).toEqual(['a', 'b'])
  })

  test('who pays follows the chosen model, and the default when none is chosen', () => {
    expect(payerLabel(undefined)).toBe('Any payer')
    expect(payerLabel('hq_managed')).toBe('ADEA credits')
    expect(payerLabel('byo_api')).toBe('Your API key')
  })
})

describe('a New conversation asked for from Virtual view', () => {
  test('is taken once, and announces itself to whoever tracks requests', () => {
    expect(takeNewConversationRequest()).toBeUndefined()
    // The request comes from a handler, outside any owner; the tracker reads it in a root.
    const tracked = createRoot((dispose) => ({ requests: newConversationRequests, dispose }))
    const before = tracked.requests()
    requestNewConversation()
    flush()
    expect(tracked.requests()).toBe(before + 1)
    tracked.dispose()
    expect(takeNewConversationRequest()).toEqual({})
    expect(takeNewConversationRequest()).toBeUndefined()
  })

  test('carries the Agent it starts with', () => {
    requestNewConversation('agent-2')
    expect(takeNewConversationRequest()).toEqual({ agentId: 'agent-2' })
    expect(takeNewConversationRequest()).toBeUndefined()
  })
})

/** The Agent view's intake over a workspace that arrives (or switches) when the test says. */
function shell(initial?: string) {
  const opened: (string | undefined)[] = []
  let switches = 0
  const mounted = createRoot((dispose) => {
    const [workspaceId, setWorkspaceId] = createSignal<string | undefined>(initial)
    createNewConversationIntake({
      workspaceId,
      open: (agentId) => opened.push(agentId),
      onWorkspaceSwitch: () => (switches += 1),
    })
    return { setWorkspaceId, dispose }
  })
  flush()
  return { ...mounted, opened, switches: () => switches }
}

describe('the Agent view taking a waiting New conversation (adea#398)', () => {
  test('a shell that mounts for the request opens it once its workspace arrives, and keeps it', () => {
    // Open as draft from another view: the request is made, then the Agent view mounts with its
    // workspace still loading.
    requestNewConversation()
    const view = shell()
    expect(view.opened).toEqual([])
    view.setWorkspaceId('w1')
    flush()
    // The workspace arriving is not a switch: the new conversation stays open with its draft.
    expect(view.opened).toEqual([undefined])
    expect(view.switches()).toBe(0)
    expect(takeNewConversationRequest()).toBeUndefined()
    view.dispose()
  })

  test('a shell already showing opens it at once; a real switch still closes it', () => {
    const view = shell('w1')
    requestNewConversation('agent-3')
    flush()
    expect(view.opened).toEqual(['agent-3'])
    view.setWorkspaceId('w2')
    flush()
    expect(view.switches()).toBe(1)
    view.dispose()
  })
})
