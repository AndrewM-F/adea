// The desktop half of prompt links (adea#398): `adea://prompt/v1/<payload>` is held for the page,
// once, and announced; a malformed one or another host is never held, and nothing about a prompt
// link reaches the sign-in receiver. The open-url boundary is mocked; no OS scheme is registered.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { encodePromptLink } from '@adea-ai/types/prompt-link'
import { createCommandSurface } from '../shell/src/commands'
import { createPromptLinkInbox } from '../shell/src/prompt-link-inbox'

const payload = encodePromptLink({ prompt: 'Review !12' }).payload!

function inbox() {
  const events = { announced: 0, presented: 0 }
  const box = createPromptLinkInbox({
    schemes: ['adea'],
    announce: () => (events.announced += 1),
    present: () => (events.presented += 1),
  })
  return { box, events }
}

describe('prompt link inbox', () => {
  test('holds a valid link once and announces it', () => {
    const { box, events } = inbox()
    expect(box.receive(`adea://prompt/v1/${payload}`)).toBe('delivered')
    expect(events).toEqual({ announced: 1, presented: 1 })
    expect(box.take()).toBe(`#prompt/v1/${payload}`)
    expect(box.take()).toBeNull()
  })

  test('leaves sign-in callbacks and other schemes to their own receivers', () => {
    const { box, events } = inbox()
    expect(box.receive('adea://auth/callback?code=x&nonce=y&state=z')).toBe('not_prompt')
    expect(box.receive(`adea-dev://prompt/v1/${payload}`)).toBe('not_prompt')
    expect(events.announced).toBe(0)
  })

  test('refuses a malformed or newer link and holds nothing', () => {
    const { box, events } = inbox()
    expect(box.receive('adea://prompt/v1/%%%')).toBe('refused')
    expect(box.receive(`adea://prompt/v2/${payload}`)).toBe('refused')
    expect(box.receive(`adea://prompt/v1/${payload}?run=1`)).toBe('refused')
    expect(events).toEqual({ announced: 0, presented: 0 })
    expect(box.take()).toBeNull()
  })

  test('only the latest link waits', () => {
    const { box } = inbox()
    const other = encodePromptLink({ prompt: 'Second' }).payload!
    box.receive(`adea://prompt/v1/${payload}`)
    box.receive(`adea://prompt/v1/${other}`)
    expect(box.take()).toBe(`#prompt/v1/${other}`)
    expect(box.take()).toBeNull()
  })

  test('the page takes it through desktop_prompt_link_take', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-prompt-link-'))
    try {
      const { box } = inbox()
      const invoke = createCommandSurface(dir, { promptLinks: { take: () => box.take() } })
      expect(await invoke('desktop_prompt_link_take')).toEqual({ ok: true, value: null })
      box.receive(`adea://prompt/v1/${payload}`)
      expect(await invoke('desktop_prompt_link_take')).toEqual({
        ok: true,
        value: `#prompt/v1/${payload}`,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a pop-out window leaves it for the main window, which comes forward', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-prompt-link-'))
    try {
      const { box } = inbox()
      const invoke = createCommandSurface(dir, { promptLinks: { take: () => box.take() } })
      box.receive(`adea://prompt/v1/${payload}`)
      // Every window hears the announcement and asks.
      expect(await invoke('desktop_prompt_link_take', {}, 'pop-out-1')).toEqual({
        ok: true,
        value: null,
      })
      expect(await invoke('desktop_prompt_link_take', {}, 'main')).toEqual({
        ok: true,
        value: `#prompt/v1/${payload}`,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
