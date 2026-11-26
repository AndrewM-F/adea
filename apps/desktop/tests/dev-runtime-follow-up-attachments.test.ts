// #1392: a message sent with stored attachments carries their ids in the follow-up queue, and
// the host re-opens them at delivery and hands their text to the harness with the message.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeFollowUpQueueRequest,
  FOLLOW_UP_ATTACHMENT_BYTES_MAX,
  type FollowUpQueueRequest,
} from '../../../packages/types/src/dev-runtime-follow-ups'
import {
  composeFollowUpPrompt,
  createFollowUpQueue,
  followUpPromptImages,
  type FollowUpAttachment,
  type FollowUpAttachmentReader,
  type FollowUpPromptImage,
  type FollowUpLiveState,
} from '../shell/src/dev-runtime/harness/follow-ups'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

function setup(files?: Map<string, FollowUpAttachment>, imageDelivery?: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-follow-up-attachments-'))
  let live: FollowUpLiveState = {
    generation: 1,
    runId: 'run-1',
    runVersion: 1,
    state: 'working',
    archived: false,
    deliverySupported: true,
    ...(imageDelivery === undefined ? {} : { imageDelivery }),
  }
  const delivered: string[] = []
  const deliveredImages: (readonly FollowUpPromptImage[] | undefined)[] = []
  const events: unknown[] = []
  const reads: string[][] = []
  const reader: FollowUpAttachmentReader | undefined = files
    ? (binding, ids) => {
        expect(binding).toEqual({ runtimeSessionId: 'session-1', generation: 1 })
        reads.push([...ids])
        return ids.map((id) => {
          const file = files.get(id)
          if (!file) throw { code: 'not_found', retryable: false, message: 'attachment_not_found' }
          return file
        })
      }
    : undefined
  const queue = createFollowUpQueue({
    dataDir,
    scope,
    key: () => Buffer.alloc(32, 7),
    resolve: () => live,
    ...(reader ? { attachments: reader } : {}),
    publish: (event) => {
      events.push(event)
    },
    isPublished: (event) => events.some((entry) => JSON.stringify(entry) === JSON.stringify(event)),
    deliver: async ({ text, images }) => {
      delivered.push(text)
      deliveredImages.push(images)
      return { ok: true }
    },
    deliveryTimeoutMs: 30,
  })
  let keys = 0
  const target = { runtimeSessionId: 'session-1', expectedGeneration: 1 }
  const execute = (request: FollowUpQueueRequest, key = `request-${++keys}`) =>
    queue.execute(request, { idempotencyKey: key, authorize: async () => () => undefined })
  const read = () => execute({ ...target, action: 'read' })
  const enqueue = async (messageId: string, text: string, attachmentIds?: string[], key?: string) =>
    execute(
      {
        ...target,
        action: 'enqueue',
        expectedVersion: (await read()).version,
        messageId,
        text,
        ...(attachmentIds ? { attachmentIds } : {}),
      },
      key
    )
  const deliver = async () => {
    live = { ...live, state: 'awaiting_input', runVersion: (live.runVersion ?? 0) + 1 }
    return execute({ ...target, action: 'deliver', expectedVersion: (await read()).version })
  }
  return {
    enqueue,
    deliver,
    read,
    delivered,
    deliveredImages,
    events,
    reads,
    setImageDelivery: (value: boolean | undefined) => {
      const { imageDelivery: _previous, ...rest } = live
      live = value === undefined ? rest : { ...rest, imageDelivery: value }
    },
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  }
}

describe('follow-up attachments (#1392)', () => {
  test('delivery hands the harness the message followed by each stored file, opened at use time', async () => {
    const files = new Map([
      [A, { name: 'notes.txt', text: 'first line\nsecond line\n' }],
      [B, { name: 'build.log', text: 'error: ```nested``` fence' }],
    ])
    const s = setup(files)
    try {
      const queued = await s.enqueue('m1', 'Please read these', [A, B])
      expect(queued.items[0]?.attachmentIds).toEqual([A, B])
      // Files change between queueing and delivery: delivery sends what is stored then.
      files.set(A, { name: 'notes.txt', text: 'updated\n' })
      const result = await s.deliver()
      expect(result.lastDelivery).toEqual({ messageId: 'm1', status: 'accepted' })
      expect(s.delivered).toEqual([
        'Please read these\n\n' +
          'Attached file: notes.txt (text/plain, 8 bytes)\n```text\nupdated\n```\n\n' +
          'Attached file: build.log (text/plain, 25 bytes)\n````text\nerror: ```nested``` fence\n````',
      ])
      expect(s.reads).toEqual([
        [A, B],
        [A, B],
      ])
    } finally {
      s.cleanup()
    }
  })

  test('queue events never carry attachment ids or text', async () => {
    const s = setup(new Map([[A, { name: 'a.txt', text: 'secret body' }]]))
    try {
      await s.enqueue('m1', 'hello', [A])
      for (const event of s.events) {
        const json = JSON.stringify(event)
        expect(json).not.toContain(A)
        expect(json).not.toContain('secret body')
        expect(json).not.toContain('hello')
      }
    } finally {
      s.cleanup()
    }
  })

  test('a missing file refuses enqueue, and a file removed after queueing refuses delivery without a claim', async () => {
    const files = new Map([[A, { name: 'a.txt', text: 'body' }]])
    const s = setup(files)
    try {
      await expect(s.enqueue('m0', 'hi', [B])).rejects.toMatchObject({ code: 'not_found' })
      await s.enqueue('m1', 'hi', [A])
      files.delete(A)
      await expect(s.deliver()).rejects.toMatchObject({ code: 'not_found' })
      expect(s.delivered).toEqual([])
      const after = await s.read()
      expect(after.items.map((item) => [item.id, item.state])).toEqual([['m1', 'queued']])
      expect(after.lastDelivery).toBeUndefined()
    } finally {
      s.cleanup()
    }
  })

  test('a host without an attachment reader refuses a message that names attachments', async () => {
    const s = setup()
    try {
      await expect(s.enqueue('m1', 'hi', [A])).rejects.toMatchObject({
        code: 'capability_unavailable',
      })
      await s.enqueue('m2', 'plain text still works')
      await s.deliver()
      expect(s.delivered).toEqual(['plain text still works'])
    } finally {
      s.cleanup()
    }
  })

  test('an image rides beside the text, named in the prompt, when the harness takes images', async () => {
    const image = { mediaType: 'image/png', contentBase64: 'iVBORw0KGgo=', byteLength: 8 } as const
    const s = setup(
      new Map<string, FollowUpAttachment>([
        [A, { name: 'shot.png', image }],
        [B, { name: 'notes.md', text: 'n' }],
      ]),
      true
    )
    try {
      await s.enqueue('m1', 'Look', [A, B])
      await s.deliver()
      expect(s.delivered).toEqual([
        'Look\n\nAttached image: shot.png (image/png, 8 bytes)\n\n' +
          'Attached file: notes.md (text/plain, 1 bytes)\n```text\nn\n```',
      ])
      expect(s.deliveredImages).toEqual([[{ name: 'shot.png', ...image }]])
    } finally {
      s.cleanup()
    }
  })

  test('a harness that takes no images refuses them at enqueue, and at delivery before a claim', async () => {
    const image = { mediaType: 'image/jpeg', contentBase64: '/9j/', byteLength: 3 } as const
    const s = setup(new Map<string, FollowUpAttachment>([[A, { name: 'shot.jpg', image }]]), false)
    try {
      await expect(s.enqueue('m0', 'hi', [A])).rejects.toMatchObject({
        code: 'capability_unavailable',
      })
      // Queued while the harness was unknown, then bound to one without images.
      s.setImageDelivery(undefined)
      await s.enqueue('m1', 'hi', [A])
      s.setImageDelivery(false)
      await expect(s.deliver()).rejects.toMatchObject({ code: 'capability_unavailable' })
      expect(s.delivered).toEqual([])
      const after = await s.read()
      expect(after.items.map((item) => [item.id, item.state])).toEqual([['m1', 'queued']])
    } finally {
      s.cleanup()
    }
  })

  test('attachments over the per-message bound are refused', async () => {
    const big = 'x'.repeat(FOLLOW_UP_ATTACHMENT_BYTES_MAX / 2 + 1)
    const s = setup(
      new Map([
        [A, { name: 'a.txt', text: big }],
        [B, { name: 'b.txt', text: big }],
      ])
    )
    try {
      await expect(s.enqueue('m1', 'hi', [A, B])).rejects.toMatchObject({ code: 'limit_exceeded' })
      expect((await s.read()).items).toEqual([])
    } finally {
      s.cleanup()
    }
  })

  test('a retry with the same key but other attachments is an idempotency conflict', async () => {
    const s = setup(
      new Map([
        [A, { name: 'a.txt', text: 'a' }],
        [B, { name: 'b.txt', text: 'b' }],
      ])
    )
    try {
      const first = await s.enqueue('m1', 'hi', [A], 'same-key')
      await expect(s.enqueue('m1', 'hi', [B], 'same-key')).rejects.toMatchObject({
        code: 'idempotency_conflict',
      })
      expect((await s.read()).version).toBe(first.version)
    } finally {
      s.cleanup()
    }
  })
})

describe('follow-up attachment request decoding', () => {
  const base = {
    runtimeSessionId: 'session-1',
    expectedGeneration: 1,
    action: 'enqueue',
    expectedVersion: 0,
    messageId: 'm1',
    text: 'hi',
  }
  test('accepts up to four distinct lowercase UUIDs', () => {
    expect(decodeFollowUpQueueRequest({ ...base, attachmentIds: [A, B] })).toMatchObject({
      attachmentIds: [A, B],
    })
  })
  test.each([
    ['empty', []],
    [
      'too many',
      [
        A,
        B,
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
        '55555555-5555-4555-8555-555555555555',
      ],
    ],
    ['duplicate', [A, A]],
    ['uppercase', ['ABCDEF01-1111-4111-8111-111111111111']],
    ['a path', ['../etc/passwd']],
  ])('refuses %s', (_label, attachmentIds) => {
    expect(() => decodeFollowUpQueueRequest({ ...base, attachmentIds })).toThrow()
  })
  test('only enqueue may name attachments', () => {
    expect(() =>
      decodeFollowUpQueueRequest({
        runtimeSessionId: 'session-1',
        expectedGeneration: 1,
        action: 'deliver',
        expectedVersion: 0,
        attachmentIds: [A],
      })
    ).toThrow()
  })
})

describe('composeFollowUpPrompt', () => {
  test('returns the text unchanged without attachments', () => {
    expect(composeFollowUpPrompt('just text', [])).toBe('just text')
  })
  test('uses a fence longer than any backtick run in the file', () => {
    const prompt = composeFollowUpPrompt('t', [{ name: 'a.md', text: '`````' }])
    expect(prompt).toBe('t\n\nAttached file: a.md (text/plain, 5 bytes)\n``````text\n`````\n``````')
  })
  test('images are named in the text and handed beside it in order', () => {
    const image = { mediaType: 'image/webp', contentBase64: 'UklG', byteLength: 3 } as const
    const attachments: FollowUpAttachment[] = [
      { name: 'b.webp', image },
      { name: 'a.txt', text: 'x' },
    ]
    expect(composeFollowUpPrompt('t', attachments)).toStartWith(
      't\n\nAttached image: b.webp (image/webp, 3 bytes)\n\nAttached file: a.txt'
    )
    expect(followUpPromptImages(attachments)).toEqual([{ name: 'b.webp', ...image }])
  })
})
