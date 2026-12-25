import { describe, expect, test } from 'bun:test'

import { installChoice } from '../src/lib/install'
import { noticeIdOf } from '../src/lib/native/push'
import { backAction, deepLinkPath, nativeShell } from '../src/lib/native/shell'
import { appLinkAssociation } from '../src/start/app-links'

const ORIGIN = 'https://octy.ink'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'

describe('the Octy app shell', () => {
  test('names its bridge version, and an app older than the minimum is unsupported', () => {
    expect(nativeShell(`${IPHONE} OctyShell/1 (production)`)).toEqual({
      bridge: 1,
      channel: 'production',
      push: false,
      supported: true,
    })
    expect(nativeShell('OctyShell/1 (dev; push)')?.push).toBe(true)
    expect(nativeShell('OctyShell/0 (dev)')?.supported).toBe(false)
    expect(nativeShell(IPHONE)).toBeUndefined()
    expect(nativeShell('OctyShell/1 (other)')).toBeUndefined()
  })

  test('opens Octy pages from links and refuses everything else', () => {
    expect(deepLinkPath('https://octy.ink/tasks/wsp_1/tsk_1?tab=diff#top', ORIGIN)).toBe(
      '/tasks/wsp_1/tsk_1?tab=diff#top'
    )
    expect(deepLinkPath('octy://agents/wsp_1/chn_1', ORIGIN)).toBe('/agents/wsp_1/chn_1')
    expect(deepLinkPath('octy-dev://home', ORIGIN)).toBe('/home')
    expect(deepLinkPath('https://octy.ink/chat/wsp_1/chn_1', ORIGIN)).toBe('/agents/wsp_1/chn_1')
    for (const link of [
      'https://evil.test/home',
      'http://octy.ink/home',
      'octy:////evil.test/home',
      'octy://auth/callback?code=1',
      'octy://api/session',
      'https://octy.ink/api/session',
      'https://octy.ink/',
      'javascript:alert(1)',
      'not a link',
    ])
      expect(deepLinkPath(link, ORIGIN)).toBeNull()
  })

  test('takes only a notice id from a notification', () => {
    const noticeId = '0b5e1c1e-7b1f-4c58-9d35-6c1e2a3f4b5d'
    expect(noticeIdOf({ data: { noticeId, path: '/settings' } })).toBe(noticeId)
    for (const notice of [
      undefined,
      {},
      { data: { noticeId: '/home' } },
      { data: { noticeId: 1 } },
    ])
      expect(noticeIdOf(notice)).toBeUndefined()
  })

  test('back closes what is open, then goes back, and leaves from Home', () => {
    const page = { overlayOpen: false, pathname: '/tasks', canGoBack: true }
    expect(backAction({ ...page, overlayOpen: true })).toBe('close-overlay')
    expect(backAction(page)).toBe('back')
    expect(backAction({ ...page, pathname: '/home' })).toBe('leave')
    expect(backAction({ ...page, canGoBack: false })).toBe('leave')
  })
})

describe('installing Octy from a browser', () => {
  const browser = { userAgent: IPHONE, touchPoints: 5, standalone: false, canPrompt: false }

  test('offers what the browser can do, and nothing once installed', () => {
    expect(installChoice(browser)).toBe('ios')
    expect(installChoice({ ...browser, userAgent: 'Mozilla/5.0 (Macintosh)' })).toBe('ios')
    expect(
      installChoice({ ...browser, userAgent: 'Mozilla/5.0 (Macintosh)', touchPoints: 0 })
    ).toBeUndefined()
    expect(installChoice({ ...browser, userAgent: 'Android', canPrompt: true })).toBe('prompt')
    expect(installChoice({ ...browser, standalone: true })).toBeUndefined()
    expect(
      installChoice({ ...browser, userAgent: `${IPHONE} OctyShell/1 (production)` })
    ).toBeUndefined()
  })
})

describe('app link files', () => {
  const apple = new Request(`${ORIGIN}/.well-known/apple-app-site-association`)
  const android = new Request(`${ORIGIN}/.well-known/assetlinks.json`)
  const print = Array.from({ length: 32 }, () => 'AB').join(':')

  test('vouch for no app until a valid signing identity is set', () => {
    for (const [request, environment] of [
      [apple, {}],
      [apple, { OCTY_APPLE_TEAM_ID: 'short' }],
      [android, {}],
      [android, { OCTY_ANDROID_CERT_SHA256: `${print},nope` }],
    ] as const)
      expect(appLinkAssociation(request, environment)?.status).toBe(404)
    expect(appLinkAssociation(new Request(`${ORIGIN}/home`), {})).toBeNull()
  })

  test('name the signed apps and only Octy pages', async () => {
    const ios = await appLinkAssociation(apple, { OCTY_APPLE_TEAM_ID: 'ABCDE12345' })!.json()
    expect(ios.applinks.details[0].appIDs).toContain('ABCDE12345.dev.adea.octy')
    const paths = ios.applinks.details[0].components.map((entry: { '/': string }) => entry['/'])
    expect(paths).toContain('/agents/*')
    expect(paths.some((path: string) => path.startsWith('/auth') || path === '/*')).toBe(false)
    const links = await appLinkAssociation(android, { OCTY_ANDROID_CERT_SHA256: print })!.json()
    expect(links[0].target).toEqual({
      namespace: 'android_app',
      package_name: 'dev.adea.octy',
      sha256_cert_fingerprints: [print],
    })
    const post = new Request(android.url, { method: 'POST' })
    expect(appLinkAssociation(post, {})?.status).toBe(405)
  })
})
