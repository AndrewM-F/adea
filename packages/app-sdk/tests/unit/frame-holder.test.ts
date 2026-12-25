// The page around a downloaded app's frame: its policy names the one address that frame may show.
import { describe, expect, test } from 'bun:test'

import { APP_FRAME_SANDBOX, appFrameHolder, frameHolder } from '../../src/frame-holder'

const src = 'http://127.0.0.1:41234/__apps/dev.example.notes/1.0.0/__frame/key?region=main'
const policyOf = (page: string) =>
  /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(page)![1]!.split('; ')

describe('the page around an app’s frame', () => {
  test('lets the frame show only the app’s own document', () => {
    const policy = policyOf(appFrameHolder({ src, title: 'Notes' }))
    expect(policy).toContain("default-src 'none'")
    expect(policy.filter((directive) => directive.startsWith('frame-src'))).toEqual([
      'frame-src http://127.0.0.1:41234/__apps/dev.example.notes/1.0.0/__frame/key',
    ])
  })

  test('sandboxes the frame without this page’s origin or its window', () => {
    expect(appFrameHolder({ src, title: 'Notes' })).toContain(`'sandbox', '${APP_FRAME_SANDBOX}'`)
    expect(APP_FRAME_SANDBOX.split(' ')).toEqual(['allow-scripts', 'allow-forms'])
  })

  test('refuses an address that would add to the policy', () => {
    for (const path of ['a;b', 'a,b', "a'b"])
      expect(() => appFrameHolder({ src: `http://127.0.0.1:1/${path}`, title: 'Notes' })).toThrow(
        'invalid frame address'
      )
  })

  test('keeps a title and a colour scheme as text', () => {
    const page = appFrameHolder({ src, title: '</script><b>', colorScheme: 'dark"><b>' })
    expect(page).not.toContain('<b>')
    expect(page.match(/<\/script>/g)).toHaveLength(1)
    expect(page).toContain('color-scheme:normal')
    const holder = { policy: "default-src 'none'", sandbox: 'allow-scripts', script: '' }
    expect(frameHolder({ ...holder, colorScheme: 'light dark' })).toContain(
      'color-scheme:light dark'
    )
  })
})
