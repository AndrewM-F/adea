import { describe, expect, test } from 'bun:test'

import type { RemoteConversation } from '../src/lib/remote-chat'
import {
  groupConversations,
  readPinnedConversations,
  writePinnedConversations,
} from '../src/lib/remote-conversation-list'
import {
  conversationAt,
  movedRemotePath,
  readLastConversation,
  remoteDestinationFor,
  remoteSettingsPath,
  writeLastConversation,
} from '../src/lib/remote-navigation'
import { visibleViewport } from '../src/lib/remote-viewport'

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
}

describe('Octy paths', () => {
  test('a desktop Settings link opens the page that answers it here', () => {
    expect(remoteSettingsPath('#settings/machines')).toBe('/machines/pair')
    expect(remoteSettingsPath('settings/machine-providers')).toBe('/connections/providers')
    expect(remoteSettingsPath('#settings/machine-octy')).toBe('/connections/providers')
    expect(remoteSettingsPath('#settings/appearance')).toBe('/settings')
    for (const hash of ['', '#w=wsp_1&c=AB', '#settings/', '#settings/a/b'])
      expect(remoteSettingsPath(hash)).toBeNull()
  })

  test('earlier paths lead to the current pages, and nothing else moves', () => {
    expect(movedRemotePath('/today')).toBe('/home')
    expect(movedRemotePath('/today/')).toBe('/home')
    expect(movedRemotePath('/chat')).toBe('/agents')
    expect(movedRemotePath('/chat/wsp_1/chn_1')).toBe('/agents/wsp_1/chn_1')
    expect(movedRemotePath('/team')).toBe('/settings/team')
    expect(movedRemotePath('/me')).toBe('/settings')
    for (const path of [
      '/',
      '/home',
      '/chat/wsp_1',
      '/chat/a/b/c',
      '/chat//evil.test',
      '/toString',
    ])
      expect(movedRemotePath(path)).toBeNull()
  })

  test('a page marks the destination it belongs to', () => {
    expect(remoteDestinationFor('/approvals')).toBe('home')
    expect(remoteDestinationFor('/agents/wsp_1/chn_1')).toBe('agents')
    expect(remoteDestinationFor('/dev')).toBe('machines')
    expect(remoteDestinationFor('/settings/team')).toBeUndefined()
  })

  test('a conversation path names its conversation, and a malformed one names none', () => {
    expect(conversationAt('/agents/wsp%201/chn_1')).toEqual({
      workspaceId: 'wsp 1',
      channelId: 'chn_1',
    })
    for (const path of ['/agents', '/agents/wsp_1', '/agents/%zz/chn_1'])
      expect(conversationAt(path)).toBeUndefined()
  })
})

describe('the last conversation', () => {
  test('comes back until it is forgotten', () => {
    const store = memoryStore()
    writeLastConversation({ workspaceId: 'w', channelId: 'c' }, store)
    expect(readLastConversation(store)).toEqual({ workspaceId: 'w', channelId: 'c' })
    writeLastConversation(undefined, store)
    expect(readLastConversation(store)).toBeUndefined()
  })

  test('damaged storage reads as none', () => {
    for (const value of ['{', '1', '{"workspaceId":1,"channelId":"c"}'])
      expect(readLastConversation(memoryStore({ 'octy:last-conversation': value }))).toBeUndefined()
  })
})

const conversation = (channelId: string, title: string): RemoteConversation => ({
  workspaceId: 'w',
  workspaceName: 'Studio',
  channelId,
  title,
  kind: 'direct_agent',
  updatedAt: '2026-12-24T00:00:00Z',
})
const list = [conversation('a', 'Octy'), conversation('b', 'Launch plan'), conversation('c', 'QA')]

const found = (query: string) =>
  groupConversations(list, [], query).recent.map((entry) => entry.channelId)

describe('the conversations drawer', () => {
  test('pinned conversations lead in the order they were pinned', () => {
    const groups = groupConversations(list, ['w/c', 'w/gone', 'w/a'], '')
    expect(groups.pinned.map((entry) => entry.channelId)).toEqual(['c', 'a'])
    expect(groups.recent.map((entry) => entry.channelId)).toEqual(['b'])
  })

  test('search matches every word against the title and the workspace', () => {
    expect(found(' studio PLAN ')).toEqual(['b'])
    expect(found('nothing')).toEqual([])
  })

  test('pins survive a reload and damaged storage', () => {
    const store = memoryStore()
    writePinnedConversations(['w/a'], store)
    expect(readPinnedConversations(store)).toEqual(['w/a'])
    expect(readPinnedConversations(memoryStore({ 'octy:pinned-conversations': '{' }))).toEqual([])
  })
})

describe('the on-screen keyboard', () => {
  test('counts as open whether it covers the window or shrinks it', () => {
    // Safari covers the page; Chrome on Android and the installed app resize the window.
    expect(visibleViewport({ inner: 800, tallest: 800, visual: 460 }, true)).toEqual({
      height: 460,
      keyboardOpen: true,
    })
    expect(visibleViewport({ inner: 460, tallest: 800, visual: 460 }, true)).toEqual({
      height: 460,
      keyboardOpen: true,
    })
  })

  test('a collapsing address bar, a zoomed page and an unfocused page do not', () => {
    expect(visibleViewport({ inner: 744, tallest: 800, visual: 744 }, true).keyboardOpen).toBe(
      false
    )
    expect(visibleViewport({ inner: 800, tallest: 800, visual: 400, scale: 2 }, true)).toEqual({
      height: 800,
      keyboardOpen: false,
    })
    expect(visibleViewport({ inner: 460, tallest: 800 }, false).keyboardOpen).toBe(false)
  })
})
