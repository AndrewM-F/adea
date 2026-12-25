import { beforeEach, describe, expect, test } from 'bun:test'
import { workspaceStore } from '@adea-ai/state'
import { isComposerKeepKey, keptTopic, leadAttempts } from '../../src/composer-keep'
import { createComposerSubmissionIdentity } from '../../src/composer-submission-identity'

test('an interrupted or repeated unchanged save retries the same canonical key', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'topic',
    bodyText: 'Question',
    artifactIds: ['artifact'],
    mentions: [],
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input, artifactIds: ['artifact'] })).toBe('key-1')
  expect(generated).toBe(1)
  identity.reset('topic')
  expect(identity.key(input)).toBe('key-2')
})

test('a changed topic, body, attachment or mention is a distinct submission', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'topic',
    bodyText: 'Question',
    artifactIds: ['artifact'],
    mentions: [],
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input, channelId: 'other' })).toBe('key-2')
  expect(identity.key({ ...input, bodyText: 'New question' })).toBe('key-3')
  expect(identity.key({ ...input, artifactIds: [] })).toBe('key-4')
  expect(identity.key({ ...input, mentions: [{ kind: 'agent', id: 'lead' }] })).toBe('key-5')
})

test('changed requested-role choice creates a new save key while unchanged choice retries', () => {
  let generated = 0
  const identity = createComposerSubmissionIdentity(() => `key-${++generated}`)
  const input = {
    channelId: 'lead-topic',
    bodyText: 'Question',
    artifactIds: [],
    mentions: [],
    submissionContext: 'lead-a-child-b',
  }
  expect(identity.key(input)).toBe('key-1')
  expect(identity.key({ ...input })).toBe('key-1')
  expect(identity.key({ ...input, submissionContext: 'lead-c-child-b' })).toBe('key-2')
})

// Drafts are what a restart brings back, so these hold after a full quit as well as a reload.
describe('kept with the drafts', () => {
  beforeEach(() => workspaceStore.replaceConventionalState({ drafts: {} }))

  test('a lead message that may have arrived as its own turn is still known as one', () => {
    // The run it may have joined is asked again after a restart, also once that run has ended.
    const asked = { choices: '{}', unsure: { dispatchId: 'run', messageId: 'question' } }
    leadAttempts.set('topic', 'key-1', asked)
    expect(leadAttempts.get('topic', 'key-1')).toEqual(asked)
    leadAttempts.set('topic', 'key-1', { choices: '{}', as: 'turn' })
    const saved = { ...workspaceStore.snapshot().drafts }
    workspaceStore.replaceConventionalState({ drafts: {} })
    expect(leadAttempts.get('topic', 'key-1')).toBeUndefined()

    for (const [key, text] of Object.entries(saved)) workspaceStore.getState().setDraft(key, text)
    expect(leadAttempts.get('topic', 'key-1')).toEqual({ choices: '{}', as: 'turn' })
    expect(leadAttempts.get('topic', 'key-2')).toBeUndefined()
    expect(leadAttempts.get('other', 'key-1')).toBeUndefined()

    // An older message settling late forgets nothing of the one after it.
    leadAttempts.settle('topic', 'key-0')
    expect(leadAttempts.get('topic', 'key-1')).toBeDefined()
    leadAttempts.settle('topic', 'key-1')
    expect(leadAttempts.get('topic', 'key-1')).toBeUndefined()
  })

  test('a new conversation asked for again keeps the title it was first asked for with', () => {
    expect(keptTopic.title('topic:1', () => 'Octy')).toBe('Octy')
    const saved = { ...workspaceStore.snapshot().drafts }
    workspaceStore.replaceConventionalState({ drafts: {} })
    for (const [key, text] of Object.entries(saved)) workspaceStore.getState().setDraft(key, text)
    // The list has learned meanwhile of the conversation that was made.
    expect(keptTopic.title('topic:1', () => 'Plan the launch')).toBe('Octy')
    expect(keptTopic.title('topic:2', () => 'Plan the launch')).toBe('Plan the launch')
    keptTopic.clear()
    expect(keptTopic.title('topic:2', () => 'Another')).toBe('Another')
  })

  test('neither is text a person typed', () => {
    leadAttempts.set('topic', 'key-1', { choices: '{}' })
    keptTopic.title('topic:1', () => 'Octy')
    const { drafts } = workspaceStore.snapshot()
    expect(
      Object.keys(drafts)
        .filter((key) => drafts[key])
        .every(isComposerKeepKey)
    ).toBe(true)
  })
})
