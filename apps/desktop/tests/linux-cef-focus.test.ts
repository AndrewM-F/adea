import { describe, expect, test } from 'bun:test'
import {
  createLinuxCefFocusForwarder,
  isAdeaWindowClass,
  linuxX11FocusBackend,
  type LinuxX11FocusBackend,
  type X11WindowClassHint,
} from '../shell/src/linux-cef-focus'

type FakeNode = {
  parent: bigint
  children: bigint[]
  viewable: boolean
  classHint?: X11WindowClassHint
}

function fakeX11(nodes: Record<string, FakeNode>, initialFocus: bigint) {
  let focused = initialFocus
  const setCalls: bigint[] = []
  const byId = new Map<bigint, FakeNode>(
    Object.entries(nodes).map(([id, node]) => [BigInt(id), node])
  )
  const titles = new Map<bigint, string>()
  const backend: LinuxX11FocusBackend = {
    rootChildren: () => [...titles.keys()],
    hasTitle: (id, title) => titles.get(id) === title,
    getInputFocus: () => focused,
    queryTree: (window) => {
      const node = byId.get(window)
      return node ? { parent: node.parent, children: node.children } : undefined
    },
    isViewable: (window) => byId.get(window)?.viewable === true,
    getClassHint: (window) => byId.get(window)?.classHint,
    setInputFocus: (window) => {
      setCalls.push(window)
      focused = window
      return true
    },
  }
  return {
    backend,
    setCalls,
    bind(
      forwarder: ReturnType<typeof createLinuxCefFocusForwarder>,
      key: string,
      id: bigint,
      duplicate = false
    ) {
      const node = byId.get(id)!
      node.viewable = false
      forwarder.construct(key, 'Adea', ({ title, hidden }) => {
        expect(hidden).toBe(true)
        titles.set(id, title)
        if (duplicate) titles.set(id + 1n, title)
        return {
          setTitle(value: string) {
            titles.set(id, value)
          },
          show() {
            expect(titles.get(id)).toBe('Adea')
            node.viewable = true
          },
        }
      })
    },
    setFocused(next: bigint) {
      focused = next
    },
    getFocused: () => focused,
  }
}

describe('isAdeaWindowClass', () => {
  test('matches Adea production and developer X11 WM_CLASS names', () => {
    expect(isAdeaWindowClass({ resName: 'Adea(Dev)-dev', resClass: 'Adea(Dev)-dev' })).toBe(true)
    expect(isAdeaWindowClass({ resName: 'adea', resClass: 'Adea' })).toBe(true)
    expect(isAdeaWindowClass({ resName: 'ghostty', resClass: 'com.mitchellh.ghostty' })).toBe(false)
    expect(isAdeaWindowClass(undefined)).toBe(false)
  })
})

describe('createLinuxCefFocusForwarder', () => {
  test('forwards focus from the outer X11 window to the deepest viewable CEF child and ignores its NotifyInferior blur', () => {
    // Mirrors the live Electrobun -> CefWindowX11 -> Chromium Aura X11 hierarchy.
    const x11 = fakeX11(
      {
        '0x1000001': {
          parent: 0x411n,
          children: [0x800004n],
          viewable: true,
          classHint: { resName: 'Adea(Dev)-dev', resClass: 'Adea(Dev)-dev' },
        },
        '0x800004': { parent: 0x1000001n, children: [0x800005n], viewable: true },
        '0x800005': { parent: 0x800004n, children: [], viewable: true },
        '0x2000001': {
          parent: 0x411n,
          children: [],
          viewable: true,
          classHint: { resName: 'ghostty', resClass: 'ghostty' },
        },
      },
      0x1000001n
    )
    const forwarder = createLinuxCefFocusForwarder(x11.backend)

    x11.bind(forwarder, 'main', 0x1000001n)
    expect(forwarder.onWindowFocus('main')).toBe(true)
    expect(x11.setCalls).toEqual([0x800005n])
    expect(x11.getFocused()).toBe(0x800005n)

    // Electrobun emits `blur` on the outer window when focus enters its child; ignore it.
    expect(forwarder.shouldIgnoreBlur('main')).toBe(true)

    // A redundant focus while focus is already on the CEF child does not call XSetInputFocus again.
    expect(forwarder.onWindowFocus('main')).toBe(false)
    expect(x11.setCalls).toEqual([0x800005n])

    // Moving to another Hyprland window (or a Wayland window where X11 focus becomes None) really blurs.
    x11.setFocused(0x2000001n)
    expect(forwarder.shouldIgnoreBlur('main')).toBe(false)
    x11.setFocused(0n)
    expect(forwarder.shouldIgnoreBlur('main')).toBe(false)

    // Hovering back onto Adea sets X11 focus to the outer window again and re-forwards to CEF.
    x11.setFocused(0x1000001n)
    expect(forwarder.onWindowFocus('main')).toBe(true)
    expect(x11.setCalls).toEqual([0x800005n, 0x800005n])
  })

  test('never touches a non-Adea window or unmapped children, and clears state on close', () => {
    const x11 = fakeX11(
      {
        '0x2000001': {
          parent: 0x411n,
          children: [0x2000002n],
          viewable: true,
          classHint: { resName: 'xfreerdp', resClass: 'xfreerdp' },
        },
        '0x2000002': { parent: 0x2000001n, children: [], viewable: true },
        '0x1000002': {
          parent: 0x411n,
          children: [0x800009n],
          viewable: true,
          classHint: { resName: 'Adea', resClass: 'Adea' },
        },
        '0x800009': { parent: 0x1000002n, children: [], viewable: false },
      },
      0x2000001n
    )
    const forwarder = createLinuxCefFocusForwarder(x11.backend)

    x11.bind(forwarder, 'pop-1', 0x1000002n)
    // Focus raced away to another X11 app before our callback ran.
    expect(forwarder.onWindowFocus('main')).toBe(false)
    expect(x11.setCalls).toEqual([])

    // CEF child is not yet mapped/viewable.
    x11.setFocused(0x1000002n)
    expect(forwarder.onWindowFocus('pop-1')).toBe(false)
    expect(x11.setCalls).toEqual([])

    // Pop-out blur after close is never ignored.
    forwarder.windowClosed('pop-1')
    expect(forwarder.shouldIgnoreBlur('pop-1')).toBe(false)
  })

  function twoWindows() {
    const outer = (child: bigint) => ({
      parent: 2n,
      children: [child],
      viewable: true,
      classHint: { resClass: 'Adea' },
    })
    const x11 = fakeX11(
      {
        10: outer(12n),
        11: { ...outer(13n), viewable: false },
        12: { parent: 10n, children: [], viewable: true },
        13: { parent: 11n, children: [], viewable: true },
        20: outer(21n),
        21: { parent: 20n, children: [], viewable: true },
      },
      20n
    )
    return x11
  }

  test('a late main focus cannot redirect or mask a pop-out, even on first focus', () => {
    const x11 = twoWindows()
    const f = createLinuxCefFocusForwarder(x11.backend)
    x11.bind(f, 'main', 10n)
    x11.bind(f, 'pop', 20n)
    expect(f.shouldIgnoreFocus('main')).toBe(true)
    expect(f.shouldIgnoreFocus('pop')).toBe(false)
    expect(f.onWindowFocus('main')).toBe(false)
    expect(f.shouldIgnoreBlur('main')).toBe(false)
    expect(f.onWindowFocus('pop')).toBe(true)
    expect(f.shouldIgnoreBlur('pop')).toBe(true)
    expect(f.shouldIgnoreFocus('pop')).toBe(false)
    x11.setFocused(10n)
    expect(f.shouldIgnoreBlur('pop')).toBe(false)
    expect(f.onWindowFocus('main')).toBe(true)
    x11.setFocused(20n)
    expect(f.onWindowFocus('main')).toBe(false)
    expect(f.shouldIgnoreBlur('main')).toBe(false)
    expect(x11.getFocused()).toBe(20n)
    f.windowClosed('pop')
    expect(f.onWindowFocus('pop')).toBe(false)
    x11.setFocused(10n)
    f.dispose()
    expect(f.onWindowFocus('main')).toBe(false)
    expect(f.shouldIgnoreBlur('main')).toBe(false)
    expect(x11.setCalls).toEqual([21n, 12n])
  })

  test('unbound, ambiguous or unrelated same-class windows never receive focus', () => {
    const x11 = twoWindows()
    const f = createLinuxCefFocusForwarder(x11.backend)
    expect(f.onWindowFocus('main')).toBe(false)
    x11.bind(f, 'main', 10n, true)
    x11.setFocused(10n)
    expect(f.onWindowFocus('main')).toBe(false)
    x11.bind(f, 'popup', 20n)
    x11.setFocused(11n)
    expect(f.onWindowFocus('popup')).toBe(false)
    expect(x11.setCalls).toEqual([])
  })

  test('focus changes during child lookup abort the handoff', () => {
    const x11 = twoWindows()
    const f = createLinuxCefFocusForwarder({
      ...x11.backend,
      queryTree(id) {
        x11.setFocused(10n)
        return x11.backend.queryTree(id)
      },
    })
    x11.bind(f, 'popup', 20n)
    expect(f.onWindowFocus('popup')).toBe(false)
    expect(x11.setCalls).toEqual([])
  })

  test('is a no-op without an X11 backend', () => {
    const forwarder = createLinuxCefFocusForwarder(undefined)
    expect(forwarder.onWindowFocus('main')).toBe(false)
    expect(forwarder.shouldIgnoreBlur('main')).toBe(false)
    expect(
      linuxX11FocusBackend({
        platform: 'darwin',
        renderer: 'native',
        log: () => undefined,
      })
    ).toBe(undefined)
    expect(
      linuxX11FocusBackend({
        platform: 'linux',
        renderer: 'cef',
        displayName: '',
        log: () => undefined,
      })
    ).toBe(undefined)
  })
})
