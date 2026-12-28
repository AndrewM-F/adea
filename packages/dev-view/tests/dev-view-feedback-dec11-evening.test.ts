// Andrew's Dec 11 evening Dev view feedback: new tabs open at the right end, the launch menu shows
// one word per agent, icons that would vanish on the theme are redrawn in a mark that shows, a
// notification's Open selects the session and focuses the pane that needs the person, the session
// card lists Zoom pane and Close pane before New tab, and source control drops checkouts of
// repositories that moved or are gone and hides archived ones.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { flush } from 'solid-js'

import { iconBodyFor, iconVanishesOn } from '../src/harness-tile'
import {
  DEV_OPEN_REQUEST_TTL_MS,
  pendingDevOpen,
  openRequestPane,
  requestDevSessionOpen,
  settleDevOpen,
} from '../src/layout/open-request'
import { createTabOrder } from '../src/sidebar/tab-order'
import type { LocalClone } from '../src/source-control-app/model/local-clones'
import {
  buildTree,
  REMOTE_LISTING_BOUND,
  type RemoteRepoFact,
} from '../src/source-control-app/model/tree'
import { launchWord } from '../src/terminal/toolbar-menus'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const memoryStorage = () => {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  }
}

describe('session tab order', () => {
  test('a new tab opens at the right end and the rest keep their places', () => {
    const order = createTabOrder(memoryStorage())
    expect(order.arrange('p', ['a', 'b'])).toEqual(['a', 'b'])
    // The sidebar lists by latest activity: the new session comes first there.
    expect(order.arrange('p', ['c', 'b', 'a'])).toEqual(['a', 'b', 'c'])
    expect(order.arrange('p', ['b', 'c', 'a'])).toEqual(['a', 'b', 'c'])
  })

  test('a closed tab leaves no gap, and the order survives a reload', () => {
    const storage = memoryStorage()
    createTabOrder(storage).arrange('p', ['a', 'b', 'c'])
    const reloaded = createTabOrder(storage)
    expect(reloaded.arrange('p', ['c', 'a'])).toEqual(['a', 'c'])
    expect(reloaded.arrange('p', ['b', 'c', 'a'])).toEqual(['a', 'b', 'c'])
    expect(reloaded.arrange('other', ['z', 'y'])).toEqual(['z', 'y'])
  })

  test('a window keeps the orders another window saved for other projects', () => {
    const storage = memoryStorage()
    const main = createTabOrder(storage)
    const popOut = createTabOrder(storage)
    main.arrange('p', ['a', 'b'])
    popOut.arrange('q', ['z'])
    main.arrange('p', ['c', 'b', 'a'])
    main.arrange('p', ['d', 'c', 'b', 'a'])
    popOut.arrange('q', ['y', 'z'])
    const reloaded = createTabOrder(storage)
    expect(reloaded.arrange('p', ['d', 'c', 'b', 'a'])).toEqual(['a', 'b', 'c', 'd'])
    expect(reloaded.arrange('q', ['y', 'z'])).toEqual(['z', 'y'])
  })

  test("a tab that changes id (a closed session's kept worktree) keeps its place", () => {
    const order = createTabOrder(memoryStorage())
    order.arrange('p', ['a', 'session:s1', 'c'])
    order.replace('p', 'session:s1', 'wt-1')
    expect(order.arrange('p', ['c', 'wt-1', 'a'])).toEqual(['a', 'wt-1', 'c'])
    order.replace('p', 'wt-1', 'session:s2')
    expect(order.arrange('p', ['session:s2', 'c', 'a'])).toEqual(['a', 'session:s2', 'c'])
  })
})

describe('launch menu', () => {
  test('each agent shows its one-word command', () => {
    expect(launchWord('claude')).toBe('claude')
    expect(launchWord('npx -y @openai/codex --full-auto')).toBe('codex')
    expect(launchWord('kirocrew chat')).toBe('kirocrew')
    expect(launchWord('  devin  ')).toBe('devin')
  })
})

describe('icons on the theme', () => {
  const allBlack = '<path d="M0 0h24v24H0z"/>'
  const allWhite = '<path fill="#FFFFFF" d="M0 0h24v24H0z"/>'
  const branded = '<path fill="#D97757" d="M0 0h24v24H0z"/>'

  test('a logo drawn in black alone vanishes on dark, one in white alone on light', () => {
    expect(iconVanishesOn(allBlack, 'dark')).toBe(true)
    expect(iconVanishesOn(allBlack, 'light')).toBe(false)
    expect(iconVanishesOn(allWhite, 'light')).toBe(true)
    expect(iconVanishesOn(allWhite, 'dark')).toBe(false)
    expect(iconVanishesOn(branded, 'dark')).toBe(false)
    expect(iconVanishesOn(branded, 'light')).toBe(false)
  })

  test('a vanishing logo is redrawn in the theme mark; a coloured one is left alone', () => {
    const dark = iconBodyFor(allBlack, 'dark')
    expect(dark).not.toBe(allBlack)
    expect(dark.startsWith('<g fill=')).toBe(true)
    const light = iconBodyFor(allWhite, 'light')
    expect(light).not.toContain('#FFFFFF')
    expect(iconBodyFor(branded, 'dark')).toBe(branded)
  })
})

describe('notification Open', () => {
  test('one request waits for the Dev view, the newest wins, and it goes stale', () => {
    // Signal writes land at the next flush, as they do between the click and the Dev view's effect.
    requestDevSessionOpen({ runtimeSessionId: 's1', terminalId: 't1' }, 1000)
    flush()
    const first = pendingDevOpen(1000)!
    requestDevSessionOpen({ runtimeSessionId: 's2', projectId: 'p', terminalId: 't2' }, 1100)
    flush()
    // The older request was replaced: settling it leaves the newer one.
    settleDevOpen(first)
    flush()
    const newer = pendingDevOpen(1100)!
    expect(newer.runtimeSessionId).toBe('s2')
    expect(newer.terminalId).toBe('t2')
    expect(pendingDevOpen(1100 + DEV_OPEN_REQUEST_TTL_MS + 1)).toBeUndefined()
    settleDevOpen(newer)
    flush()
    expect(pendingDevOpen(1100)).toBeUndefined()
  })

  test('the pane that opens runs what waits, or shows the chat it waits in', () => {
    const pane = { kind: 'leaf', pane: 'terminal' } as const
    const shell = { ...pane, id: 'shell', resourceId: 't-shell' }
    const agent = { ...pane, id: 'agent', resourceId: 't-agent' }
    const panes = {
      leaves: [shell, agent],
      terminalOf: (leaf: { resourceId?: string }) => leaf.resourceId,
      runsAgent: (leaf: { id: string }) => leaf.id === 'agent',
      chatLeafId: 'shell',
    }
    expect(openRequestPane({ terminalId: 't-shell' }, panes)).toBe('shell')
    expect(openRequestPane({}, panes)).toBe('agent')
    expect(openRequestPane({}, { ...panes, leaves: [shell] })).toBeUndefined()
    // Its agent runs in no terminal: the pane its chat shows in, over the old shell there.
    expect(openRequestPane({ chat: true }, panes)).toBe('shell')
  })

  test('the Dev view focuses the pane running the waiting terminal', () => {
    const entry = read('../src/dev-workspace-entry.tsx')
    expect(entry).toContain('pendingDevOpen')
    expect(entry).toContain('openRequestPane')
    // A question in chat alone brings chat up under Agent TUI too.
    expect(entry).toContain("setSessionSurface(request.runtimeSessionId, 'chat')")
    expect(entry).toContain('markNeedsYouSeen')
  })
})

describe('New terminal session card', () => {
  test('Zoom pane and Close pane follow Float, and New tab comes after them', () => {
    const tips = read('../src/terminal/session-tips.tsx')
    const order = ['dev.float-pane', 'dev.zoom-pane', 'dev.close-pane', 'dev.new-terminal'].map(
      (id) => tips.indexOf(`'${id}'`)
    )
    expect(order.every((at) => at > 0)).toBe(true)
    expect(order.toSorted((a, b) => a - b)).toEqual(order)
  })

  test('a tab opened with a startup prompt shows no card', () => {
    const pane = read('../src/terminal/terminal-pane.tsx')
    expect(pane).toMatch(/sessionTipsShown[\s\S]{0,200}!openedWithStartup/)
  })
})

const lab = (nameWithOwner: string, archived = false): RemoteRepoFact => ({
  provider: 'gitlab',
  host: 'gitlab.com',
  nameWithOwner,
  ...(archived ? { archived } : {}),
})
const clone = (name: string, ownerPath: string): LocalClone => ({
  path: `/Users/amf/Developer/${name}`,
  remotes: [{ provider: 'gitlab', host: 'gitlab.com', ownerPath }],
})
const rows = (tree: ReturnType<typeof buildTree>) =>
  tree.owners.map((owner) => [
    owner.owner,
    owner.projects.map(
      (row) =>
        `${row.name}${row.local ? ' (local)' : row.remote ? ' (remote)' : ''}${row.archived ? ' archived' : ''}`
    ),
  ])

describe('source control after repositories moved', () => {
  test('a checkout of a moved project opens as the project where it lives now', () => {
    const tree = buildTree(
      [],
      [],
      new Map(),
      {},
      [lab('adea-ai/ade/adea'), lab('adea-ai/ade/themes')],
      [clone('adea', 'adea-ai/adea')]
    )
    expect(rows(tree)).toEqual([['adea-ai/ade', ['adea (local)', 'themes (remote)']]])
  })

  test('a checkout whose project the whole listing no longer has is not listed', () => {
    const tree = buildTree(
      [],
      [],
      new Map(),
      {},
      [lab('adea-ai/ade/adea')],
      [clone('old', 'gone/old')]
    )
    expect(rows(tree)).toEqual([['adea-ai/ade', ['adea (remote)']]])
  })

  test('past the listing bound an unlisted checkout still lists', () => {
    const many = Array.from({ length: REMOTE_LISTING_BOUND }, (_, index) => lab(`big/r${index}`))
    const tree = buildTree([], [], new Map(), {}, many, [clone('old', 'gone/old')])
    expect(tree.owners.some((owner) => owner.owner === 'gone')).toBe(true)
  })

  test('archived repositories are marked so they sit behind Show more', () => {
    const tree = buildTree([], [], new Map(), {}, [lab('nifty/live'), lab('nifty/old', true)], [])
    expect(rows(tree)).toEqual([['nifty', ['live (remote)', 'old (remote) archived']]])
  })
})
