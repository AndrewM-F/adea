import { describe, expect, test } from 'bun:test'
import type { AgentSummary, ProjectSummary } from '@adea-ai/types'

import { createRoot, flush } from 'solid-js'
import { payerLabel } from '../../src/lead-payer'

import {
  modelChoiceId,
  newConversationAgents,
  newConversationProjects,
  newConversationTitle,
} from '../../src/new-conversation-model'
import {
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
