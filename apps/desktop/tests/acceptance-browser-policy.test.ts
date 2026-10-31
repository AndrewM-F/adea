import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  acceptanceShellPort,
  restrictAcceptanceClientResponse,
} from '../shell/src/acceptance/browser-policy'
import { acceptanceEntryFrom } from '../shell/scripts/acceptance-entry.mjs'

describe('acceptance browser boundaries', () => {
  test('requires an explicit canonical bounded listener port', () => {
    expect(acceptanceShellPort('4789')).toBe(4789)
    for (const value of [undefined, '', '0', '04789', '65536', '1.0', '-1', '3x']) {
      expect(() => acceptanceShellPort(value)).toThrow()
    }
  })

  test('client responses restrict browser resources to the owned shell origin', async () => {
    const response = restrictAcceptanceClientResponse(
      new Response('body', { status: 200, headers: { 'content-type': 'text/html' } }),
      4789
    )
    expect(await response.text()).toBe('body')
    expect(response.headers.get('content-type')).toBe('text/html')
    const policy = response.headers.get('content-security-policy')!
    expect(policy).toContain("default-src 'self'")
    expect(policy).toContain("connect-src 'self' ws://127.0.0.1:4789")
    expect(policy).toContain("frame-src 'none'")
    expect(policy).toContain("form-action 'none'")
    expect(policy).not.toContain('https:')
  })

  test('the generated worker alone enforces the browser policy', () => {
    const source = readFileSync(join(import.meta.dir, '../shell/src/bun/index.ts'), 'utf8')
    const generated = acceptanceEntryFrom(source)
    expect(generated).toContain('const PORT = acceptanceShellPort(process.env.ADEA_SHELL_PORT)')
    expect(generated).toContain('restrictAcceptanceClientResponse(await serveDesktopClient(')
    expect(source).not.toContain('restrictAcceptanceClientResponse')
  })

  test('acceptance native patch blocks off-origin navigation, downloads and popups', () => {
    const patch = readFileSync(
      join(import.meta.dir, '../shell/patches/electrobun-2.0.1-acceptance-native.patch'),
      'utf8'
    )
    expect(patch).toContain('adeaAcceptanceNavigationURL(newURL)')
    expect(patch).toContain('navigationAction.shouldPerformDownload')
    expect(patch).toContain('WKNavigationResponsePolicyCancel')
    expect(patch).toContain('Never forward popup events')
    expect(patch).toContain('adeaAcceptanceRefuse();')
  })
})
