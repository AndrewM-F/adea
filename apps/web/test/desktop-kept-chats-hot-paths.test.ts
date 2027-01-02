// Equivalence, privacy and operation bounds for the desktop kept-chat notices. These run at
// startup and on every workspace mount; repeated notices must reuse the cached locale formatter,
// read each shell source once and never serialize or persist local paths.
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { toast } from '@adea-ai/ui/components/ui/toast'

import {
  showBroughtBack,
  showDamagedSettings,
  showKeptChats,
  showSpendCapStandIn,
} from '../src/lib/desktop-kept-chats'

type Shown = Parameters<typeof toast.show>[0]
const shown: Shown[] = []
const show = spyOn(toast, 'show').mockImplementation((options) => {
  shown.push(options)
  return shown.length
})
const dismiss = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
beforeEach(() => void (shown.length = 0))
afterAll(() => {
  show.mockRestore()
  dismiss.mockRestore()
})

type OperationCounts = {
  dateAllocations: number
  toLocaleStringCalls: number
  dateTimeFormatConstructions: number
  jsonParse: number
  jsonStringify: number
  storageReads: number
  storageWrites: number
}

async function countOperations<T>(run: () => T | Promise<T>): Promise<{
  value: T
  counts: OperationCounts
}> {
  const counts: OperationCounts = {
    dateAllocations: 0,
    toLocaleStringCalls: 0,
    dateTimeFormatConstructions: 0,
    jsonParse: 0,
    jsonStringify: 0,
    storageReads: 0,
    storageWrites: 0,
  }
  const originalDate = Date
  const originalToLocaleString = originalDate.prototype.toLocaleString
  const originalDateTimeFormat = Intl.DateTimeFormat
  const originalJsonParse = JSON.parse
  const originalJsonStringify = JSON.stringify
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

  const countingDate = new Proxy(originalDate, {
    construct(target, args) {
      counts.dateAllocations += 1
      return Reflect.construct(target, args, target)
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, args)
    },
  })
  const countingDateTimeFormat = new Proxy(originalDateTimeFormat, {
    construct(target, args) {
      counts.dateTimeFormatConstructions += 1
      return Reflect.construct(target, args, target)
    },
    apply(target, _thisArg, args) {
      counts.dateTimeFormatConstructions += 1
      return Reflect.construct(target, args, target)
    },
  })
  const fakeStorage = {
    get length() {
      counts.storageReads += 1
      return 0
    },
    key() {
      counts.storageReads += 1
      return null
    },
    getItem() {
      counts.storageReads += 1
      return null
    },
    setItem() {
      counts.storageWrites += 1
    },
    removeItem() {
      counts.storageWrites += 1
    },
    clear() {
      counts.storageWrites += 1
    },
  }

  ;(globalThis as unknown as { Date: DateConstructor }).Date = countingDate as DateConstructor
  originalDate.prototype.toLocaleString = function (this: Date, ...args: unknown[]) {
    counts.toLocaleStringCalls += 1
    return (originalToLocaleString as (...inner: unknown[]) => string).apply(this, args)
  } as Date['toLocaleString']
  ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat =
    countingDateTimeFormat as typeof Intl.DateTimeFormat
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    counts.jsonParse += 1
    return originalJsonParse.apply(this, args)
  } as typeof JSON.parse
  JSON.stringify = function (...args: Parameters<typeof JSON.stringify>) {
    counts.jsonStringify += 1
    return originalJsonStringify.apply(this, args)
  } as typeof JSON.stringify
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage })

  try {
    return { value: await run(), counts }
  } finally {
    ;(globalThis as unknown as { Date: DateConstructor }).Date = originalDate
    originalDate.prototype.toLocaleString = originalToLocaleString
    ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat =
      originalDateTimeFormat
    JSON.parse = originalJsonParse
    JSON.stringify = originalJsonStringify
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
}

describe('desktop kept-chat notice equivalence', () => {
  test('brought-back notices match native locale formatting for valid and invalid dates', () => {
    const copyFromValues = [
      '2026-12-24T10:00:00.000Z',
      '2026-12-24T10:00:00Z',
      '2026-01-01T00:00:00.000Z',
      '1970-01-01T00:00:00.000Z',
      'not-a-date',
      '',
      '+275760-09-13T00:00:00.000Z',
      '-271821-04-20T00:00:00.000Z',
    ]
    const kept = '/data/adea/local-agent/conversations.sqlite.corrupt-1'
    for (const what of ['chats and tasks', 'projects and sessions'] as const) {
      for (const copyFrom of copyFromValues) {
        showBroughtBack(what, { kept, copyFrom })
        const last = shown.at(-1)!
        const from = new Date(copyFrom).toLocaleString([], {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
        expect(last.title).toBe(`ADEA brought back the ${what} saved on this computer.`)
        expect(last.description).toBe(
          `The file was damaged, so ADEA opened its copy from ${from}. Anything newer is missing. The damaged file is kept at ${kept}`
        )
        expect(last.persistent).toBe(true)
        expect(last.tone).toBe('destructive')
      }
    }
  })

  test('unexpected runtimes keep the previous title and key fallback', () => {
    const copyFrom = '2026-12-24T10:00:00.000Z'
    const kept = '/data/kept'
    const from = new Date(copyFrom).toLocaleString([], {
      dateStyle: 'medium',
      timeStyle: 'short',
    })
    showBroughtBack('other' as never, { kept, copyFrom })
    expect(shown[0]!.title).toBe('ADEA brought back the other saved on this computer.')
    expect(shown[0]!.description).toBe(
      `The file was damaged, so ADEA opened its copy from ${from}. Anything newer is missing. The damaged file is kept at ${kept}`
    )
  })

  test('read rejections show nothing and synchronous reader throws stay errors', async () => {
    await showKeptChats(() => Promise.reject(new Error('unknown command')))
    await showSpendCapStandIn(() => Promise.reject(new Error('unknown command')))
    await showDamagedSettings(() => Promise.reject(new Error('unknown command')))
    expect(shown).toHaveLength(0)

    await expect(
      showKeptChats(() => {
        throw new Error('sync kept read failed')
      })
    ).rejects.toThrow('sync kept read failed')
    await expect(
      showSpendCapStandIn(() => {
        throw new Error('sync spend read failed')
      })
    ).rejects.toThrow('sync spend read failed')
    await expect(
      showDamagedSettings(() => {
        throw new Error('sync settings read failed')
      })
    ).rejects.toThrow('sync settings read failed')
    expect(shown).toHaveLength(0)
  })

  test('single and repeated damaged settings keep the exact wording and count', async () => {
    await showDamagedSettings(async () => ['/data/device-sync.json'])
    await showDamagedSettings(async () => ['/data/a.json', '/data/b.json'])
    await showDamagedSettings(async () => [])
    expect(shown).toHaveLength(2)
    expect(shown[0]!.description).toBe(
      'They are back to their defaults. The damaged file is /data/device-sync.json'
    )
    expect(shown[1]!.description).toBe(
      'They are back to their defaults. The damaged files are /data/a.json, /data/b.json'
    )
    expect(
      shown.every(
        ({ title }) => title === 'ADEA could not read some settings saved on this computer.'
      )
    ).toBe(true)
  })
})

describe('desktop kept-chat notice operation bounds', () => {
  test('a cold module constructs one locale formatter across invalid, unchanged and updated dates', async () => {
    const cold = (await import(
      new URL('../src/lib/desktop-kept-chats.ts?hot-path-cold=1', import.meta.url).href
    )) as typeof import('../src/lib/desktop-kept-chats')
    shown.length = 0
    const kept = '/data/kept'
    const { counts } = await countOperations(() => {
      cold.showBroughtBack('chats and tasks', { kept, copyFrom: 'not-a-date' })
      cold.showBroughtBack('chats and tasks', { kept, copyFrom: '2026-12-24T10:00:00.000Z' })
      cold.showBroughtBack('projects and sessions', { kept, copyFrom: '2026-12-25T10:00:00.000Z' })
      cold.showBroughtBack('chats and tasks', { kept, copyFrom: '2026-12-26T10:00:00.000Z' })
    })
    expect(counts).toEqual({
      dateAllocations: 4,
      toLocaleStringCalls: 0,
      dateTimeFormatConstructions: 1,
      jsonParse: 0,
      jsonStringify: 0,
      storageReads: 0,
      storageWrites: 0,
    })
    expect(shown).toHaveLength(4)
    expect(shown[0]!.description).toContain('from Invalid Date.')
    expect(shown[3]!.description).toContain(
      new Date('2026-12-26T10:00:00.000Z').toLocaleString([], {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    )
  })

  test('warm brought-back notices reuse the formatter on unchanged and updated fixtures', async () => {
    showBroughtBack('chats and tasks', {
      kept: '/data/kept',
      copyFrom: '2026-12-24T10:00:00.000Z',
    })
    shown.length = 0
    const kept = `/data/adea/local-agent/${'deep/'.repeat(20)}conversations.sqlite.corrupt-1`
    const unchanged = '2026-12-24T10:00:00.000Z'
    const updates = [
      '2026-12-25T10:00:00.000Z',
      '2026-12-26T10:00:00.000Z',
      '2026-12-27T10:00:00.000Z',
    ]
    const { counts } = await countOperations(() => {
      for (let index = 0; index < 100; index += 1)
        showBroughtBack('chats and tasks', { kept, copyFrom: unchanged })
      for (let index = 0; index < 60; index += 1)
        showBroughtBack(index % 2 === 0 ? 'chats and tasks' : 'projects and sessions', {
          kept,
          copyFrom: updates[index % updates.length]!,
        })
    })
    expect(counts).toEqual({
      dateAllocations: 160,
      toLocaleStringCalls: 0,
      dateTimeFormatConstructions: 0,
      jsonParse: 0,
      jsonStringify: 0,
      storageReads: 0,
      storageWrites: 0,
    })
    expect(shown).toHaveLength(160)
  })

  test('startup notices read each source once and scan a large damaged-settings fixture linearly', async () => {
    const cycles = 20
    const largeFiles = Array.from(
      { length: 512 },
      (_, index) => `/data/adea/settings/${String(index).padStart(4, '0')}.json`
    )
    const largeKeptPath = `/data/adea/local-agent/${'deep/'.repeat(20)}conversations.sqlite.corrupt-1`
    let lengthReads = 0
    let indexReads = 0
    let joinReads = 0
    const watchedFiles = new Proxy(largeFiles, {
      get(target, property, receiver) {
        if (property === 'length') lengthReads += 1
        else if (property === 'join') joinReads += 1
        else if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property)) indexReads += 1
        return Reflect.get(target, property, receiver)
      },
    })
    const reads = { kept: 0, spend: 0, damaged: 0 }
    const expectedKept = `The file is damaged, so ADEA started a new one. The old file is kept at ${largeKeptPath}`
    const expectedDamaged = `They are back to their defaults. The damaged files are ${largeFiles.join(', ')}`
    shown.length = 0
    const { counts } = await countOperations(async () => {
      for (let index = 0; index < cycles; index += 1) {
        await Promise.all([
          showKeptChats(async () => {
            reads.kept += 1
            return largeKeptPath
          }),
          showSpendCapStandIn(async () => {
            reads.spend += 1
            return index % 2 === 0 ? 'last' : 'default'
          }),
          showDamagedSettings(async () => {
            reads.damaged += 1
            return watchedFiles
          }),
        ])
      }
    })
    expect(counts).toEqual({
      dateAllocations: 0,
      toLocaleStringCalls: 0,
      dateTimeFormatConstructions: 0,
      jsonParse: 0,
      jsonStringify: 0,
      storageReads: 0,
      storageWrites: 0,
    })
    expect(reads).toEqual({ kept: cycles, spend: cycles, damaged: cycles })
    expect(lengthReads).toBeLessThanOrEqual(cycles * 2)
    expect(joinReads).toBe(cycles)
    expect(indexReads).toBe(cycles * largeFiles.length)
    expect(shown).toHaveLength(cycles * 3)
    expect(shown.filter(({ description }) => description === expectedKept)).toHaveLength(cycles)
    expect(shown.filter(({ description }) => description === expectedDamaged)).toHaveLength(cycles)
    expect(
      shown.filter(
        ({ description }) => description === 'No cap applies until you pick one in Settings › Octy.'
      )
    ).toHaveLength(cycles / 2)
  })

  test('local paths stay verbatim in notices and are never serialized or written to storage', async () => {
    const path = '/data/adea/local-agent/corrupt-<script>alert(1)</script>\n"quoted"\\path'
    const { counts } = await countOperations(async () => {
      await showKeptChats(async () => path)
    })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.title).toBe('ADEA could not read the chats and tasks saved on this computer.')
    expect(shown[0]!.description).toBe(
      `The file is damaged, so ADEA started a new one. The old file is kept at ${path}`
    )
    expect(shown[0]!.persistent).toBe(true)
    expect(counts.jsonParse).toBe(0)
    expect(counts.jsonStringify).toBe(0)
    expect(counts.storageReads).toBe(0)
    expect(counts.storageWrites).toBe(0)
  })

  test('default readers invoke each shell command once and preserve missing-bridge rejection', async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = []
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    ;(globalThis as unknown as { window?: unknown }).window = {
      __adeaDesktop: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push([command, args])
          if (command === 'local_agent_kept_store') return '/data/kept'
          if (command === 'pi_spend_cap_stand_in') return 'default'
          if (command === 'desktop_damaged_settings') return ['/data/device-sync.json']
          throw new Error(`unexpected ${command}`)
        },
        listen: async () => () => undefined,
      },
    }
    try {
      await showKeptChats()
      await showSpendCapStandIn()
      await showDamagedSettings()
      expect(calls).toEqual([
        ['local_agent_kept_store', undefined],
        ['pi_spend_cap_stand_in', undefined],
        ['desktop_damaged_settings', undefined],
      ])
      expect(shown).toHaveLength(3)

      shown.length = 0
      delete (globalThis as unknown as { window?: unknown }).window
      await expect(showKeptChats()).rejects.toThrow('ADEA desktop shell bridge is unavailable')
      await expect(showSpendCapStandIn()).rejects.toThrow(
        'ADEA desktop shell bridge is unavailable'
      )
      await expect(showDamagedSettings()).rejects.toThrow(
        'ADEA desktop shell bridge is unavailable'
      )
      expect(shown).toHaveLength(0)
    } finally {
      if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })
})
