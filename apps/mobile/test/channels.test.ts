import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { buildNumber, offlinePage, shellIdentity } from '../src/channels.ts'

describe('Octy app builds', () => {
  test('each channel installs beside the others and opens one origin', () => {
    const dev = shellIdentity({})
    const preview = shellIdentity({ OCTY_CHANNEL: 'preview' })
    const production = shellIdentity({ OCTY_CHANNEL: 'production' })
    const all = [dev, preview, production]
    expect(new Set(all.map((shell) => shell.appId)).size).toBe(3)
    expect(new Set(all.map((shell) => shell.scheme)).size).toBe(3)
    expect(production).toMatchObject({
      appId: 'dev.adea.octy',
      origin: 'https://octy.ink',
      cleartext: false,
    })
    expect(preview.cleartext).toBe(false)
    expect(dev.origin).toBe('http://localhost:3000')
  })

  test('only the dev app opens plain http, and only on this computer', () => {
    expect(shellIdentity({ OCTY_WEB_URL: 'http://10.0.2.2:3000' }).cleartext).toBe(true)
    for (const environment of [
      { OCTY_WEB_URL: 'http://192.168.1.4:3000' },
      { OCTY_CHANNEL: 'preview', OCTY_WEB_URL: 'http://localhost:3000' },
      { OCTY_CHANNEL: 'production', OCTY_WEB_URL: 'https://other.example' },
      { OCTY_WEB_URL: 'https://octy.ink/home' },
      { OCTY_CHANNEL: 'nightly' },
    ])
      expect(() => shellIdentity(environment)).toThrow()
  })

  test('the offline page holds the address it reopens', () => {
    const page = readFileSync(resolve(import.meta.dirname, '../www/index.html'), 'utf8')
    const filled = offlinePage(page, 'https://octy.ink')
    expect(filled).toContain('<meta name="octy-origin" content="https://octy.ink" />')
    // Android serves this file alone, so it may not load another one.
    expect(filled).not.toMatch(/<(?:script|link)[^>]*(?:src|href)=/)
    expect(() => offlinePage('<html></html>', 'https://octy.ink')).toThrow()
  })

  test('store build numbers grow with the version', () => {
    expect(buildNumber('1.24.3')).toBe(1_024_003)
    expect(buildNumber('0.171.0')).toBeGreaterThan(buildNumber('0.170.999'))
    expect(() => buildNumber('1.2.3-rc.1')).toThrow()
  })
})
