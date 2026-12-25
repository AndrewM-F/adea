import { expect, test } from 'bun:test'
import {
  clearSimCharacter,
  commitSimCharacter,
  navigateSimDesigner,
  savedSimCharacter,
} from '../src/lib/sim-route'

function fixture() {
  let href = 'https://app.example/?view=virtual&characterDesigner=1&other=retained#settings/account'
  let notifications = 0
  const kept = new Map<string, string>()
  const state = { router: 'retained' }
  const win = {
    location: {
      get href() {
        return href
      },
    },
    localStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    },
    history: {
      state,
      replaceState(next: unknown, _: string, url: URL) {
        expect(next).toBe(state)
        href = url.toString()
      },
    },
    dispatchEvent() {
      notifications++
      return true
    },
  } as unknown as Window
  const abort = new AbortController()
  const request = {
    signal: abort.signal,
    workspaceId: 'one',
    surface: 'character-designer',
    bridgeId: 'nonce-one',
    attempt: 1,
  }
  const current = { workspaceId: 'one', surface: 'character-designer', bridgeId: 'nonce-one' }
  return { win, request, current, abort, href: () => href, notifications: () => notifications }
}

test('save commits the parent selection before acknowledging, preserving other route state', () => {
  const f = fixture()
  expect(commitSimCharacter(f.win, 'avatar-id', f.request, f.current)).toBe(true)
  const url = new URL(f.href())
  expect(url.searchParams.get('character')).toBe('avatar-id')
  expect(url.searchParams.get('other')).toBe('retained')
  expect(url.hash).toBe('#settings/account')
  expect(f.notifications()).toBe(1)
})

test('a saved character comes back without the address, only in its own workspace', () => {
  const f = fixture()
  expect(savedSimCharacter(f.win.localStorage, 'one')).toBeUndefined()
  commitSimCharacter(f.win, 'avatar-id', f.request, f.current)
  expect(savedSimCharacter(f.win.localStorage, 'one')).toBe('avatar-id')
  expect(savedSimCharacter(f.win.localStorage, 'two')).toBeUndefined()
  expect(savedSimCharacter(f.win.localStorage, undefined)).toBeUndefined()

  clearSimCharacter(f.win)
  clearSimCharacter(f.win)
  expect(new URL(f.href()).searchParams.has('character')).toBe(false)
  expect(new URL(f.href()).searchParams.get('other')).toBe('retained')
  expect(f.notifications()).toBe(2)
  expect(savedSimCharacter(f.win.localStorage, 'one')).toBe('avatar-id')
})

test('cancelled, superseded and malformed saves cannot overwrite the parent route', () => {
  const f = fixture()
  const before = f.href()
  for (const patch of [
    { workspaceId: 'two' },
    { surface: 'hq' },
    { bridgeId: 'old' },
    { attempt: 0 },
    { attempt: NaN },
  ])
    expect(commitSimCharacter(f.win, 'avatar-id', { ...f.request, ...patch }, f.current)).toBe(
      false
    )
  expect(commitSimCharacter(f.win, 'invalid value', f.request, f.current)).toBe(false)
  expect(savedSimCharacter(f.win.localStorage, 'one')).toBeUndefined()
  f.abort.abort()
  expect(commitSimCharacter(f.win, 'avatar-id', f.request, f.current)).toBe(false)
  expect(f.href()).toBe(before)
  expect(f.notifications()).toBe(0)
})

test('HQ navigation chooses one designer on the parent route and retains the character', () => {
  const f = fixture()
  commitSimCharacter(f.win, 'avatar-id', f.request, f.current)
  navigateSimDesigner(f.win, 'room-designer')
  let url = new URL(f.href())
  expect(url.searchParams.get('roomDesigner')).toBe('1')
  expect(url.searchParams.has('characterDesigner')).toBe(false)
  navigateSimDesigner(f.win, 'character-designer')
  url = new URL(f.href())
  expect(url.searchParams.get('characterDesigner')).toBe('1')
  expect(url.searchParams.has('roomDesigner')).toBe(false)
  expect(url.searchParams.get('character')).toBe('avatar-id')
})
