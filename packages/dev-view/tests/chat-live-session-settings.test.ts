// A pop-out opened late in a live harness conversation never sees the log's settings report the
// main window saw, and showed the harness default ("Claude Code default · High") while the main
// window showed "Claude Opus 5.5 · Medium" (device check, Dec 18). Windows share what they know.
import { describe, expect, test } from 'bun:test'

import {
  MAX_SHARED_LIVE_SETTINGS,
  liveSettingsKey,
  readSharedLiveSettings,
  writeSharedLiveSettings,
} from '../src/chat/live-session-settings'

class MemoryStorage {
  values = new Map<string, string>()
  get length() {
    return this.values.size
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null
  }
  getItem(key: string) {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.values.set(key, value)
  }
  removeItem(key: string) {
    this.values.delete(key)
  }
  clear() {
    this.values.clear()
  }
}

describe('live run settings shared between windows', () => {
  test('another window reads what one window knew', () => {
    const storage = new MemoryStorage()
    writeSharedLiveSettings('run-a', { modelId: 'claude-opus-5-5', effort: 'medium' }, storage)
    expect(readSharedLiveSettings('run-a', storage)).toEqual({
      modelId: 'claude-opus-5-5',
      effort: 'medium',
    })
    expect(readSharedLiveSettings('run-b', storage)).toBeUndefined()
  })

  test('knowing only the level keeps the model another window shared', () => {
    const storage = new MemoryStorage()
    writeSharedLiveSettings('run-a', { modelId: 'claude-opus-5-5' }, storage)
    writeSharedLiveSettings('run-a', { effort: 'high' }, storage)
    expect(readSharedLiveSettings('run-a', storage)).toEqual({
      modelId: 'claude-opus-5-5',
      effort: 'high',
    })
  })

  test('nothing known writes nothing, and a bad entry reads as nothing', () => {
    const storage = new MemoryStorage()
    writeSharedLiveSettings('run-a', {}, storage)
    expect(storage.length).toBe(0)
    storage.setItem(liveSettingsKey('run-a'), '{not json')
    expect(readSharedLiveSettings('run-a', storage)).toBeUndefined()
  })

  test('the oldest runs go past the cap', () => {
    const storage = new MemoryStorage()
    for (let index = 0; index <= MAX_SHARED_LIVE_SETTINGS; index += 1)
      writeSharedLiveSettings(`run-${index}`, { effort: 'low' }, storage, () => index)
    expect(storage.length).toBe(MAX_SHARED_LIVE_SETTINGS)
    expect(readSharedLiveSettings('run-0', storage)).toBeUndefined()
    expect(readSharedLiveSettings(`run-${MAX_SHARED_LIVE_SETTINGS}`, storage)).toEqual({
      effort: 'low',
    })
  })
})
