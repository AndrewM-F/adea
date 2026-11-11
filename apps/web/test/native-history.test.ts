import { describe, expect, test } from 'bun:test'

import { restoreNativeHistoryScript } from '../src/lib/native-history'

class FakeHistory {
  calls: string[] = []
  pushState(_state: unknown, _title: string, url?: string) {
    this.calls.push(`push ${url}`)
  }
  replaceState(_state: unknown, _title: string, url?: string) {
    this.calls.push(`replace ${url}`)
  }
}

const run = (history: FakeHistory) =>
  new Function('window', restoreNativeHistoryScript)({ history })

describe('restoreNativeHistoryScript', () => {
  test('removes a host wrapper that swallows history writes while Cmd is held', () => {
    const history = new FakeHistory()
    // Electrobun's preload assigns its wrappers on the instance.
    history.pushState = () => undefined
    history.replaceState = () => undefined

    run(history)
    history.replaceState(null, '', '#settings/account')
    history.pushState(null, '', '/?scene=work')

    expect(history.calls).toEqual(['replace #settings/account', 'push /?scene=work'])
  })

  test('leaves an unwrapped history as it is', () => {
    const history = new FakeHistory()
    run(history)
    history.replaceState(null, '', '#settings/keyboard')
    expect(history.calls).toEqual(['replace #settings/keyboard'])
    expect(Object.prototype.hasOwnProperty.call(history, 'replaceState')).toBe(false)
  })
})
