import { describe, expect, test } from 'bun:test'

import {
  createPageDiagnostics,
  diagnosticUrl,
} from '../shell/src/dev-runtime/browser/page-diagnostics'

describe('lane page diagnostics', () => {
  test('console calls keep their level and text', () => {
    const diagnostics = createPageDiagnostics()
    expect(
      diagnostics.translate('Runtime.consoleAPICalled', {
        type: 'error',
        args: [
          { type: 'string', value: 'boom' },
          { type: 'number', value: 42 },
        ],
      })
    ).toEqual({
      level: 'error',
      category: 'console',
      message: 'error: boom 42',
    })
    expect(
      diagnostics.translate('Runtime.consoleAPICalled', {
        type: 'warning',
        args: [],
      })?.level
    ).toBe('warning')
  })

  test('an uncaught exception is an error row with where it was thrown', () => {
    const diagnostics = createPageDiagnostics()
    expect(
      diagnostics.translate('Runtime.exceptionThrown', {
        exceptionDetails: {
          text: 'Uncaught',
          url: 'https://example.test/app.js?token=secret',
          lineNumber: 9,
          exception: { description: 'ReferenceError: nope is not defined' },
        },
      })
    ).toEqual({
      level: 'error',
      category: 'console',
      message: 'ReferenceError: nope is not defined (https://example.test/app.js:10)',
    })
  })

  test('a 404 and a 500 are network rows, and a 200 is not', () => {
    const diagnostics = createPageDiagnostics()
    const response = (status: number) =>
      diagnostics.translate('Network.responseReceived', {
        requestId: `r${status}`,
        response: {
          status,
          statusText: 'Status',
          url: 'https://example.test/missing.png?sig=x',
        },
      })
    expect(response(404)).toEqual({
      level: 'warning',
      category: 'network',
      message: '404 Status: https://example.test/missing.png',
    })
    expect(response(500)?.level).toBe('error')
    expect(response(200)).toBeUndefined()
  })

  test('a failed load names the URL its request was sent to', () => {
    const diagnostics = createPageDiagnostics()
    diagnostics.translate('Network.requestWillBeSent', {
      requestId: 'r1',
      request: { url: 'https://cdn.example.test/lib.js' },
    })
    expect(
      diagnostics.translate('Network.loadingFailed', {
        requestId: 'r1',
        errorText: 'net::ERR_NAME_NOT_RESOLVED',
      })
    ).toEqual({
      level: 'error',
      category: 'network',
      message: 'request failed (net::ERR_NAME_NOT_RESOLVED): https://cdn.example.test/lib.js',
    })
    // Cancelled loads and the lane's own policy refusals are not failures worth a row.
    expect(
      diagnostics.translate('Network.loadingFailed', {
        requestId: 'r2',
        canceled: true,
      })
    ).toBeUndefined()
    expect(
      diagnostics.translate('Network.loadingFailed', {
        requestId: 'r3',
        errorText: 'net::ERR_BLOCKED_BY_CLIENT',
      })
    ).toBeUndefined()
  })

  test('browser log entries are console rows, except the network ones', () => {
    const diagnostics = createPageDiagnostics()
    expect(
      diagnostics.translate('Log.entryAdded', {
        entry: {
          source: 'security',
          level: 'error',
          text: 'Refused to load the script',
        },
      })
    ).toEqual({
      level: 'error',
      category: 'console',
      message: 'security: Refused to load the script',
    })
    expect(
      diagnostics.translate('Log.entryAdded', {
        entry: {
          source: 'network',
          level: 'error',
          text: 'Failed to load resource',
        },
      })
    ).toBeUndefined()
  })

  test('URLs keep only origin and path', () => {
    expect(diagnosticUrl('https://user:pw@example.test/a/b?token=1#frag')).toBe(
      'https://example.test/a/b'
    )
    expect(diagnosticUrl('data:text/plain,hello')).toBe('data: URL')
    expect(diagnosticUrl('not a url')).toBe('unparsable URL')
  })
})
