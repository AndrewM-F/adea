import { describe, expect, test } from 'bun:test'

import { createTelegramTransport } from '../shell/src/local-agent/messaging/telegram'

const token = ['123456789', 'x'.repeat(35)].join(':')
const signal = AbortSignal.timeout(1000)
const message = {
  message_id: 123,
  date: 1_800_000_000,
  from: { id: 77, is_bot: false },
  chat: { id: 77, type: 'private' },
  text: 'Hello',
}

describe('Telegram messaging transport', () => {
  test('accepts messages from the person in their own private chat only', async () => {
    const updates = [
      { update_id: 5, message },
      { update_id: 2, message: { ...message, chat: { type: 'group', id: -77 } } },
      { update_id: 4, message: { ...message, from: { ...message.from, id: 78 } } },
      { update_id: 6, message: { ...message, forward_origin: { type: 'hidden_user' } } },
      { update_id: 7, message: { ...message, text: undefined, photo: [{}] } },
    ]
    const transport = createTelegramTransport(token, (async () =>
      Response.json({ ok: true, result: updates })) as typeof fetch)
    expect(await transport.poll(2, signal)).toEqual([
      { id: 2 },
      { id: 4 },
      {
        id: 5,
        message: {
          chatId: 77,
          senderId: 77,
          messageId: 123,
          sentAtSeconds: message.date,
          text: 'Hello',
        },
      },
      { id: 6 },
      { id: 7, message: { chatId: 77, senderId: 77, messageId: 123, sentAtSeconds: message.date } },
    ])
  })

  test('rejects a provider error without surfacing token-bearing detail', async () => {
    const transport = createTelegramTransport(token, (async (url, init) => {
      expect(String(url)).toStartWith('https://api.telegram.org/')
      expect(init?.redirect).toBe('error')
      return Response.json({ ok: false, description: String(url) }, { status: 409 })
    }) as typeof fetch)
    const failure = await transport.poll(undefined, signal).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'polling_conflict', message: 'polling_conflict' })
    expect(String(failure)).not.toContain(token)
  })

  test('sends bounded protected plain text as a reply to the exact message', async () => {
    const transport = createTelegramTransport(token, (async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        chat_id: 77,
        text: 'a'.repeat(3999) + '…',
        reply_parameters: { message_id: 123, allow_sending_without_reply: false },
        link_preview_options: { is_disabled: true },
        protect_content: true,
      })
      return Response.json({
        ok: true,
        result: { message_id: 124, chat: { id: 77 }, reply_to_message: { message_id: 123 } },
      })
    }) as typeof fetch)
    await expect(
      transport.reply(
        { chatId: 77, senderId: 77, messageId: 123, sentAtSeconds: message.date },
        'a'.repeat(5000),
        signal
      )
    ).resolves.toBe(124)
  })
})
