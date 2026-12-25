import { describe, expect, test } from 'bun:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCommandSurface, isExternalOpenableUrl } from '../shell/src/commands'

describe('external link handoff', () => {
  test('opens plain credential-free web links only', () => {
    expect(
      isExternalOpenableUrl('https://github.com/adea-ai/adea/issues/new?template=feedback.yml')
    ).toBe(true)
    expect(isExternalOpenableUrl('https://github.com/adea-ai/adea')).toBe(true)
    expect(isExternalOpenableUrl('http://localhost:4097/status')).toBe(true)
    expect(isExternalOpenableUrl('https://user:secret@example.com')).toBe(false)
    expect(isExternalOpenableUrl('file:///etc/passwd')).toBe(false)
    expect(isExternalOpenableUrl('javascript:alert(1)')).toBe(false)
    expect(isExternalOpenableUrl('adea://auth/callback')).toBe(false)
    expect(isExternalOpenableUrl('not a url')).toBe(false)
    expect(isExternalOpenableUrl('')).toBe(false)
  })

  test('opens a mail link, unless it asks for more than a message', () => {
    expect(isExternalOpenableUrl('mailto:ada@example.com')).toBe(true)
    expect(isExternalOpenableUrl('mailto:ada@example.com?Subject=Hi&body=Hello%20there')).toBe(true)
    expect(isExternalOpenableUrl('mailto:ada@example.com?attach=/etc/passwd')).toBe(false)
  })

  test('refuses a mail link that could add a header or an argument for the mail program', () => {
    expect(isExternalOpenableUrl('mailto:ada@example.com?body=One%0D%0ATwo')).toBe(true)
    expect(
      isExternalOpenableUrl('mailto:ada@example.com?subject=Hi%0D%0ABcc:eve@evil.example')
    ).toBe(false)
    expect(isExternalOpenableUrl('mailto:ada@example.com%0ABcc:eve@evil.example')).toBe(false)
    expect(isExternalOpenableUrl('mailto:ada@example.com?body=a%00b')).toBe(false)
    expect(isExternalOpenableUrl('mailto:ada@example.com" /attach "/etc/passwd')).toBe(false)
  })

  test('hands the system browser the parsed link, not the text it was asked with', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-external-open-'))
    const opened: string[] = []
    try {
      const invoke = createCommandSurface(dataDir, {
        openBrowser: async (link) => {
          opened.push(link)
          return { opened: true }
        },
      })
      const reply = await invoke('shell_open_external', { url: ' https://example.com/a "b"?c="d"' })
      expect(reply).toEqual({ ok: true, value: null })
      expect(opened).toEqual(['https://example.com/a%20%22b%22?c=%22d%22'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
