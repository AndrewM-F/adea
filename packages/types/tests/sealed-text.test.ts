import { describe, expect, test } from 'bun:test'

import {
  formatSealedText,
  isSealedText,
  openSealedTexts,
  parseSealedText,
  readTaskFollowUpCommand,
  SEALED_TEXT_PLACEHOLDERS,
  storableText,
  withSealedTextPlaceholders,
  type SealedText,
  type SealedTextField,
} from '../src/index'

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const CHANNEL = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'
const ARTIFACT = '44444444-4444-4444-8444-444444444444'

const seal = (field: SealedTextField, recordId: string, text = 'canary'): string =>
  formatSealedText({
    field,
    recordId,
    ckv: 1,
    nonce: 'n'.repeat(16),
    ciphertext: Buffer.from(text).toString('base64url'),
  })
const open = async (_workspaceId: string, { ciphertext }: SealedText) =>
  Buffer.from(ciphertext, 'base64url').toString()

const followUpCommand = (title: string) => ({
  op: 'schedule',
  id: CHANNEL,
  title,
  dueAt: '2026-12-26T09:00:00.000Z',
})

describe('a sealed text', () => {
  test('is one string that says what it is of, and only its exact shape is read', () => {
    const text = seal('task-title', TASK)
    expect(parseSealedText(text)).toEqual({
      field: 'task-title',
      recordId: TASK,
      ckv: 1,
      nonce: 'n'.repeat(16),
      ciphertext: Buffer.from('canary').toString('base64url'),
    })
    for (const bad of [
      'adea-sealed:1:',
      text.replace('task-title', 'constructor'),
      text.replace('task-title', 'project-name'),
      text.replace(TASK, 'task'),
      text.replace(':1:n', ':0:n'),
      `${text} `,
      `${text}\n`,
      text.replace('n'.repeat(16), 'n'.repeat(15)),
    ]) {
      expect(isSealedText(bad)).toBe(true)
      expect(parseSealedText(bad)).toBeUndefined()
    }
    expect(isSealedText('Plan the launch')).toBe(false)
  })

  test('is stored only for its own record and field, and within the size its text could have', () => {
    const own = { field: 'channel-title', recordId: CHANNEL } as const
    expect(storableText(seal('channel-title', CHANNEL), 120, own)).toBe(true)
    expect(storableText(seal('channel-title', TASK), 120, own)).toBe(false)
    expect(storableText(seal('task-title', CHANNEL), 120, own)).toBe(false)
    expect(storableText(seal('channel-title', CHANNEL), 120, { ...own, recordId: undefined })).toBe(
      false
    )
    // The longest text of the limit fits, however many bytes its characters take.
    expect(storableText(seal('channel-title', CHANNEL, '界'.repeat(120)), 120, own)).toBe(true)
    expect(storableText(seal('channel-title', CHANNEL, 'x'.repeat(2_000)), 120, own)).toBe(false)
    // Readable text keeps its own rule, and one that only looks sealed is refused.
    expect(storableText('Plan', 120, own)).toBe(true)
    expect(storableText('  ', 120, own)).toBe(false)
    expect(storableText('x'.repeat(121), 120, own)).toBe(false)
    expect(storableText('adea-sealed:1:hello', 120, own)).toBe(false)
    expect(storableText(7, 120, own)).toBe(false)
  })

  test('is a check’s title only for the task that holds it', () => {
    const own = followUpCommand(seal('task-follow-up', TASK))
    expect(readTaskFollowUpCommand(own, TASK)).toBeDefined()
    expect(readTaskFollowUpCommand(own)).toBeUndefined()
    expect(readTaskFollowUpCommand(own, ARTIFACT)).toBeUndefined()
    expect(readTaskFollowUpCommand(followUpCommand('Look again'))).toBeDefined()
  })

  test('keeps ordinary JSON intact and hides fields unknown to an older reader', () => {
    const ordinary = '{ "title": "Launch" }'
    expect(withSealedTextPlaceholders(ordinary)).toBe(ordinary)
    const future = seal('task-title', TASK).replace('task-title', 'future-title')
    expect(JSON.parse(withSealedTextPlaceholders(JSON.stringify({ title: future })))).toEqual({
      title: 'Private',
    })
  })

  test('becomes its placeholder for a client that does not know it', () => {
    const json = JSON.stringify([
      { title: seal('channel-title', CHANNEL), note: 'adea-sealed' },
      { filename: seal('artifact-name', ARTIFACT), title: 'Readable “title”' },
    ])
    expect(JSON.parse(withSealedTextPlaceholders(json))).toEqual([
      { title: 'Private conversation', note: 'adea-sealed' },
      { filename: 'Private file', title: 'Readable “title”' },
    ])
  })
})

describe('opening an answer', () => {
  test('invalid artifact details stay private without hiding the next valid artifact', async () => {
    const artifact = (details: string) => ({
      id: ARTIFACT,
      provenance: { kind: 'octy_result', details: seal('artifact-details', ARTIFACT, details) },
    })
    for (const invalid of ['null', '[]', '"text"', '{']) {
      const answer = artifact(invalid)
      expect(await openSealedTexts(answer, WORKSPACE, open)).toEqual({
        id: ARTIFACT,
        provenance: { kind: 'octy_result', details: '' },
        unopened: true,
      })
    }
    const retry = artifact(JSON.stringify({ url: 'https://example.com' }))
    expect(await openSealedTexts(retry, WORKSPACE, open)).toEqual({
      id: ARTIFACT,
      provenance: { kind: 'octy_result', url: 'https://example.com' },
    })
  })

  test('opens each field where it belongs, for the workspace that holds it', async () => {
    const asked: string[] = []
    const answer = {
      channels: [{ id: CHANNEL, title: seal('channel-title', CHANNEL, 'Launch') }],
      task: {
        id: TASK,
        workspaceId: 'other',
        title: seal('task-title', TASK, 'Write'),
        objective: seal('task-objective', TASK, 'All of it'),
        followUps: [{ id: 'check', title: seal('task-follow-up', TASK, 'Look again') }],
      },
      artifact: {
        id: ARTIFACT,
        filename: seal('artifact-name', ARTIFACT, 'Brief'),
        provenance: {
          kind: 'octy_result',
          details: seal(
            'artifact-details',
            ARTIFACT,
            JSON.stringify({ url: 'https://example.com', kind: 'forged', size: 3 })
          ),
        },
      },
      // A memory's source has no id of its own: it names the task it came from.
      source: { taskId: TASK, channelId: CHANNEL, title: seal('task-title', TASK, 'Write') },
      results: [{ id: TASK, label: seal('task-title', TASK, 'Write'), secondary: 'Task' }],
    }
    const opened = await openSealedTexts(answer, WORKSPACE, async (workspaceId, sealed) => {
      asked.push(workspaceId)
      return open(workspaceId, sealed)
    })
    expect(opened as unknown).toEqual({
      channels: [{ id: CHANNEL, title: 'Launch' }],
      task: {
        id: TASK,
        workspaceId: 'other',
        title: 'Write',
        objective: 'All of it',
        followUps: [{ id: 'check', title: 'Look again' }],
      },
      artifact: {
        id: ARTIFACT,
        filename: 'Brief',
        // The details add what the record does not say, and never change what it does.
        provenance: { kind: 'octy_result', url: 'https://example.com' },
      },
      source: { taskId: TASK, channelId: CHANNEL, title: 'Write' },
      results: [{ id: TASK, label: 'Write', secondary: 'Task' }],
    })
    expect(asked.filter((workspaceId) => workspaceId === 'other')).toHaveLength(3)
  })

  test('never shows a text on another record or field, and marks what did not open', async () => {
    const answer = {
      tasks: [
        // Another task's title, the task's own title as its objective, and one whose key is missing.
        { id: TASK, title: seal('task-title', ARTIFACT) },
        { id: TASK, title: 'Readable', objective: seal('task-title', TASK) },
        { id: TASK, title: seal('task-title', TASK, 'locked') },
        // A check stands inside its task, never as the task's own title.
        { id: TASK, title: seal('task-follow-up', TASK) },
      ],
      projectName: 'adea-sealed:1:hello',
    }
    const opened = await openSealedTexts(answer, WORKSPACE, async (workspaceId, sealed) => {
      const text = await open(workspaceId, sealed)
      if (text === 'locked') throw new Error('RELAY_CONTENT_KEY_UNAVAILABLE')
      return text
    })
    expect(opened as unknown).toEqual({
      tasks: [
        { id: TASK, title: 'Private task', unopened: true },
        { id: TASK, title: 'Readable', objective: 'Private task', unopened: true },
        { id: TASK, title: 'Private task', unopened: true },
        { id: TASK, title: 'Private check', unopened: true },
      ],
      projectName: 'Private',
      unopened: true,
    })
    const unkeyed = await openSealedTexts(
      { id: CHANNEL, title: seal('channel-title', CHANNEL) },
      WORKSPACE,
      () => undefined
    )
    expect(unkeyed as unknown).toEqual({
      id: CHANNEL,
      title: SEALED_TEXT_PLACEHOLDERS['channel-title'],
      unopened: true,
    })
  })
})
