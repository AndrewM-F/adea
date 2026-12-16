import type { BrowserLane } from '@adea-ai/types/dev-runtime'

import { isPreviewableRow, type PreviewableServer } from './ports-model'

export type BrowserNavigationLane = Pick<BrowserLane, 'id' | 'generation'>

export type BrowserNavigationRequest = Readonly<{
  operation: 'dev.browser.navigate'
  lane: BrowserNavigationLane
  body: Readonly<{
    browserLaneId: string
    expectedGeneration: number
    url: string
  }>
  resource: Readonly<{
    kind: 'browser_lane'
    id: string
    generation: number
  }>
}>

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const LOCAL_HOST = /^(localhost|\[[0-9a-f:]+\]|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i
const HOST_LIKE = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i

/** A lane with nothing loaded reports `about:blank`; the address field shows that as empty. */
export function displayBrowserUrl(url: string | undefined): string {
  return !url || url === 'about:blank' ? '' : url
}

/**
 * What the address field navigates to: a URL as typed, a bare host with its
 * scheme added (http for this machine, https otherwise), or a web search for
 * anything else.
 */
export function resolveBrowserAddress(input: string): string {
  const text = input.trim()
  if (!text) return ''
  if (SCHEME.test(text)) return text
  if (LOCAL_HOST.test(text)) return `http://${text}`
  if (HOST_LIKE.test(text)) return `https://${text}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`
}

export function buildBrowserNavigationRequest(
  url: string,
  lane: BrowserNavigationLane | undefined
): BrowserNavigationRequest | null {
  const requestedUrl = url.trim()
  if (!requestedUrl || !lane) return null

  return {
    operation: 'dev.browser.navigate',
    lane,
    body: {
      browserLaneId: lane.id,
      expectedGeneration: lane.generation,
      url: requestedUrl,
    },
    resource: { kind: 'browser_lane', id: lane.id, generation: lane.generation },
  }
}

export function buildPortNavigationRequest(
  row: PreviewableServer,
  lanes: readonly BrowserNavigationLane[],
  activeLane: BrowserNavigationLane | undefined
): BrowserNavigationRequest | null {
  if (!isPreviewableRow(row) || (row.source === 'scanner' && !row.preview)) return null

  const lane = row.preview
    ? lanes.find((candidate) => candidate.id === row.preview?.browserLaneId)
    : activeLane
  return buildBrowserNavigationRequest(row.requestedUrl, lane)
}
