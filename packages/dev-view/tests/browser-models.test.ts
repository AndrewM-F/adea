// Browser pane models. Mini-player source-size cases are transcribed from
// t3code previewMiniPlayerLayout.test.ts (MIT); ports merge cases from
// useDiscoveredLocalServers.test.ts; annotation submission cases from
// AnnotationKeyboard.test.ts. Adea cases: previewability gating and command
// builder invariants.
import { describe, expect, test } from 'bun:test'
import { devOperationMetadataFor_dev_browser_navigate } from '@adea-ai/types/dev-runtime-metadata'

import { resolveDeviceMiniPlayerSourceSize } from '../src/browser/mini-preview-layout'
import { canonicalKey, isPreviewableRow, mergeServers } from '../src/browser/ports-model'
import {
  buildPortNavigationRequest,
  displayBrowserUrl,
  resolveBrowserAddress,
} from '../src/browser/navigation-model'
import { resolveAnnotationSubmission } from '../src/browser/annotation-model'
import { buildDevCommand } from '../src/browser/command'
import { buildDevCommandFromMetadata } from '../src/browser/command-core'

const scannerServer = (port: number, overrides: Record<string, unknown> = {}) => ({
  host: 'localhost',
  port,
  url: `http://localhost:${port}/`,
  processName: 'vite',
  owner: 'adea' as const,
  health: 'listening' as const,
  ...overrides,
})

describe('mini player source size (t3code ports)', () => {
  test('device source size (t3code/orca cases)', () => {
    expect(resolveDeviceMiniPlayerSourceSize('ios', null).width).toBe(1000)
    expect(
      resolveDeviceMiniPlayerSourceSize('ios', {
        width: 1179,
        height: 2556,
        orientation: 'landscape_left',
      })
    ).toEqual({ width: 2556, height: 1179 })
  })
})

describe('ports menu merge (t3code ports)', () => {
  test('loopback aliases collapse to one entry', () => {
    expect(canonicalKey('Localhost', 5173)).toBe('loopback:5173')
    expect(canonicalKey('127.0.0.1', 5173)).toBe('loopback:5173')
    expect(canonicalKey('[::1]', 5173)).toBe('loopback:5173')
    expect(canonicalKey('example.test', 5173)).toBe('example.test:5173')
  })

  test('configured entries keep their full URL and sort first', () => {
    const rows = mergeServers({
      scanner: [scannerServer(3000)],
      configuredUrls: ['http://localhost:8080/app?token=1#debug'],
    })
    expect(rows[0]).toMatchObject({
      port: 8080,
      source: 'configured',
      requestedUrl: 'http://localhost:8080/app?token=1#debug',
    })
    expect(rows[1]).toMatchObject({ port: 3000, source: 'scanner' })
  })

  test('non-loopback and non-http configured URLs are ignored', () => {
    const rows = mergeServers({
      scanner: [],
      configuredUrls: ['https://example.test/', 'ws://localhost:8080', 'not a url'],
    })
    expect(rows).toEqual([])
  })

  test('only proven Adea-owned listening rows are previewable', () => {
    expect(
      isPreviewableRow(scannerServer(3000, { owner: 'adea', health: 'listening' }) as never)
    ).toBe(true)
    expect(isPreviewableRow(scannerServer(3000, { owner: 'unknown' }) as never)).toBe(false)
    expect(isPreviewableRow(scannerServer(3000, { health: 'stale' }) as never)).toBe(false)
  })

  test('port preview builds an explicit generation-bound navigation request without URL focus', () => {
    const lanes = [
      { id: 'lane-preview', generation: 8 },
      { id: 'lane-active', generation: 4 },
    ]
    const requestedUrl = 'http://localhost:5173/nested/page?mode=preview#details'
    const row = mergeServers({
      scanner: [
        scannerServer(5173, {
          url: requestedUrl,
          preview: { browserLaneId: 'lane-preview', url: requestedUrl },
        }),
      ],
      configuredUrls: [],
    })[0]

    expect(buildPortNavigationRequest(row, lanes, lanes[1])).toEqual({
      operation: 'dev.browser.navigate',
      lane: lanes[0],
      body: {
        browserLaneId: 'lane-preview',
        expectedGeneration: 8,
        url: requestedUrl,
      },
      resource: { kind: 'browser_lane', id: 'lane-preview', generation: 8 },
    })
  })

  test('a server of this session opens in the lane shown, one in its sandbox too', () => {
    const lane = { id: 'lane-active', generation: 4 }
    const [row] = mergeServers({ scanner: [scannerServer(5173)], configuredUrls: [] })
    expect(buildPortNavigationRequest(row, [lane], lane)?.body).toEqual({
      browserLaneId: 'lane-active',
      expectedGeneration: 4,
      url: 'http://localhost:5173/',
    })
    expect(buildPortNavigationRequest({ ...row, host: 'sandbox-1' }, [lane], lane)?.body.url).toBe(
      'http://localhost:5173/'
    )
  })

  test('port preview stays inert without its bound lane or proven ownership', () => {
    const row = mergeServers({ scanner: [scannerServer(5173)], configuredUrls: [] })[0]
    expect(buildPortNavigationRequest(row, [], undefined)).toBeNull()
    expect(
      buildPortNavigationRequest(
        { ...row, owner: 'external' },
        [{ id: 'lane-active', generation: 4 }],
        { id: 'lane-active', generation: 4 }
      )
    ).toBeNull()
  })
})

describe('annotation model (t3code ports)', () => {
  test('keyboard submissions: Enter attach, Cmd/Ctrl+Enter send, Shift/IME null', () => {
    expect(
      resolveAnnotationSubmission({
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        isComposing: false,
      })
    ).toBe('attach')
    expect(
      resolveAnnotationSubmission({
        key: 'Enter',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        isComposing: false,
      })
    ).toBe('send')
    expect(
      resolveAnnotationSubmission({
        key: 'Enter',
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        isComposing: false,
      })
    ).toBe('send')
    expect(
      resolveAnnotationSubmission({
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        isComposing: false,
      })
    ).toBeNull()
    expect(
      resolveAnnotationSubmission({
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        isComposing: true,
      })
    ).toBeNull()
  })
})

describe('command builder', () => {
  test('commands bind capabilities from the registry and require resources', () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const command = buildDevCommand(
      {
        operation: 'dev.browser.navigate',
        scope,
        body: { browserLaneId: 'lane-1', expectedGeneration: 2, url: 'https://example.test/' },
        resource: { kind: 'browser_lane', id: 'lane-1', generation: 2 },
      },
      {
        now: () => new Date('2026-09-18T12:00:00.000Z'),
        randomId: () => '00000000-0000-4000-8000-000000000004',
        nonce: () => 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      }
    )
    expect(command.capabilities).toEqual(['dev.browser.control'])
    expect(command.expiresAt).toBe('2026-09-18T12:01:00.000Z')
    expect(() =>
      buildDevCommand({
        operation: 'dev.browser.navigate',
        scope,
        body: {},
      })
    ).toThrow(/requires a resource/)
    expect(() =>
      buildDevCommand({
        operation: 'dev.browser.lanes',
        scope,
        body: {},
        resource: { kind: 'browser_lane', id: 'x', generation: 1 },
      })
    ).toThrow(/does not bind a resource/)
  })

  test('metadata-bound commands derive their operation from the selected registry entry', () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const command = buildDevCommandFromMetadata(
      devOperationMetadataFor_dev_browser_navigate,
      {
        scope,
        body: { browserLaneId: 'lane-1', expectedGeneration: 2, url: 'https://example.test/' },
        resource: { kind: 'browser_lane', id: 'lane-1', generation: 2 },
      },
      {
        now: () => new Date('2026-09-18T12:00:00.000Z'),
        randomId: () => '00000000-0000-4000-8000-000000000004',
        nonce: () => 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      }
    )

    expect(command.operation).toBe('dev.browser.navigate')
    expect(command.capabilities).toEqual(['dev.browser.control'])
    expect(command.resource).toEqual({ kind: 'browser_lane', id: 'lane-1', generation: 2 })
    expect(() =>
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_browser_navigate, {
        scope,
        body: {},
      })
    ).toThrow(/requires a resource/)
  })
})

describe('browser address field', () => {
  test('a lane with nothing loaded shows an empty address', () => {
    expect(displayBrowserUrl('about:blank')).toBe('')
    expect(displayBrowserUrl(undefined)).toBe('')
    expect(displayBrowserUrl('https://adea.dev/docs')).toBe('https://adea.dev/docs')
  })

  test('typed text becomes a URL or a search', () => {
    expect(resolveBrowserAddress('  https://adea.dev/docs ')).toBe('https://adea.dev/docs')
    expect(resolveBrowserAddress('adea.dev/docs?x=1')).toBe('https://adea.dev/docs?x=1')
    expect(resolveBrowserAddress('localhost:5173')).toBe('http://localhost:5173')
    expect(resolveBrowserAddress('127.0.0.1:3000/a')).toBe('http://127.0.0.1:3000/a')
    expect(resolveBrowserAddress('app.localhost:5173/a')).toBe('http://app.localhost:5173/a')
    expect(resolveBrowserAddress('[::1]:3000')).toBe('http://[::1]:3000')
    expect(resolveBrowserAddress('devbox:3000/a?b=1')).toBe('http://devbox:3000/a?b=1')
    expect(resolveBrowserAddress('münchen.de/straße')).toBe('https://münchen.de/straße')
    expect(resolveBrowserAddress('例え.jp')).toBe('https://例え.jp')
    expect(resolveBrowserAddress('note: 12')).toBe('https://duckduckgo.com/?q=note%3A%2012')
    expect(resolveBrowserAddress('solid js signals')).toBe(
      'https://duckduckgo.com/?q=solid%20js%20signals'
    )
    expect(resolveBrowserAddress('what is 1.5 + 2')).toBe(
      'https://duckduckgo.com/?q=what%20is%201.5%20%2B%202'
    )
    expect(resolveBrowserAddress('   ')).toBe('')
  })
})
