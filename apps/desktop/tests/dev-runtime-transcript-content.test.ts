import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '../../../packages/types/src/dev-runtime'
import {
  filteredTranscriptText,
  transcriptEvent,
  transcriptPromptText,
} from '../shell/src/dev-runtime/harness/transcript-content'

type OperationCounts = {
  regexReplaceCalls: number
  regexReplaceChars: number
  textEncodeCalls: number
  codePointAtCalls: number
}

function countOperations<T>(run: () => T): { value: T; counts: OperationCounts } {
  const counts: OperationCounts = {
    regexReplaceCalls: 0,
    regexReplaceChars: 0,
    textEncodeCalls: 0,
    codePointAtCalls: 0,
  }
  const originalReplace = Reflect.get(RegExp.prototype, Symbol.replace) as (
    string: string,
    replaceValue: string | ((...args: never[]) => string)
  ) => string
  const originalEncode = Reflect.get(TextEncoder.prototype, 'encode') as (
    input?: string
  ) => Uint8Array
  const originalCodePointAt = Reflect.get(String.prototype, 'codePointAt') as (
    index?: number
  ) => number | undefined
  Reflect.set(
    RegExp.prototype,
    Symbol.replace,
    function (
      this: RegExp,
      string: string,
      replaceValue: string | ((...args: never[]) => string)
    ): string {
      counts.regexReplaceCalls += 1
      counts.regexReplaceChars += string.length
      return Reflect.apply(originalReplace, this, [string, replaceValue])
    }
  )
  Reflect.set(TextEncoder.prototype, 'encode', function (this: TextEncoder, input?: string) {
    counts.textEncodeCalls += 1
    return Reflect.apply(originalEncode, this, [input])
  })
  Reflect.set(String.prototype, 'codePointAt', function (this: string, index?: number) {
    counts.codePointAtCalls += 1
    return Reflect.apply(originalCodePointAt, this, [index])
  })
  try {
    return { value: run(), counts }
  } finally {
    Reflect.set(RegExp.prototype, Symbol.replace, originalReplace)
    Reflect.set(TextEncoder.prototype, 'encode', originalEncode)
    Reflect.set(String.prototype, 'codePointAt', originalCodePointAt)
  }
}

function runtimeEvent(overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: 'event-a',
    runtimeSessionId: 'session-a',
    generation: 1,
    seq: '1',
    occurredAt: '2026-01-01T00:00:00.000Z',
    receivedAt: '2026-01-01T00:00:00.000Z',
    source: 'native',
    sourceEventId: 'source-a',
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind: 'turn.user_input',
    payload: { text: 'safe' },
    ...overrides,
  } as RuntimeEvent
}

describe('transcript content projection', () => {
  test('removes non-display controls, repairs surrogates and preserves display whitespace', () => {
    const input =
      'keep\tthis\nand\rthis\u0000\u0001\u0007\u0008\u000b\u000c\u000e\u001f\u007f😀日本語\ud800tail'
    expect(filteredTranscriptText(input)).toBe('keep\tthis\nand\rthis😀日本語\ufffdtail')
  })

  test('redacts credentials, key-value secrets, URL passwords, home paths and PEM blocks', () => {
    expect(
      filteredTranscriptText(
        'Authorization: Bearer a.b-c_123 password=hunter2 ACCESS_TOKEN=access-secret refresh_token="refresh secret" https://user:pass@example.com/path /Users/alice/private C:\\Users\\bob\\Desktop'
      )
    ).toBe(
      '[secret redacted] [secret redacted] [secret redacted] [secret redacted] [secret redacted] https://[secret redacted]@example.com/path ~/private ~\\Desktop'
    )
    expect(
      filteredTranscriptText(
        '-----BEGIN PRIVATE KEY-----\nsecret material\n-----END PRIVATE KEY-----\nvisible'
      )
    ).toBe('[secret redacted]\nvisible')
    expect(filteredTranscriptText('run --my-token=abc -x-api-key: "d e" --a--secret=f')).toBe(
      'run --[secret redacted] -[secret redacted] --[secret redacted]'
    )
    expect(filteredTranscriptText('token=abc sk-abcdefghijk pk-abcdefghijk Bearer abcdef')).toBe(
      '[secret redacted] [secret redacted] [secret redacted] Bearer [secret redacted]'
    )
  })

  test('bounds prompts to 16 KiB of UTF-8 at code-point boundaries after filtering', () => {
    expect(transcriptPromptText('hello\n\tworld\u0000')).toEqual({
      text: 'hello\n\tworld',
      textTruncated: false,
    })
    expect(transcriptPromptText('bad\ud800text').text).toBe('bad\ufffdtext')
    expect(transcriptPromptText('😀'.repeat(4096))).toEqual({
      text: '😀'.repeat(4096),
      textTruncated: false,
    })
    const overflow = transcriptPromptText('😀'.repeat(4097))
    expect(overflow.text).toBe('😀'.repeat(4096))
    expect(overflow.textTruncated).toBe(true)
    const mixed = transcriptPromptText('😀é日'.repeat(9000))
    expect(new TextEncoder().encode(mixed.text).byteLength).toBe(16_384)
    expect(mixed.textTruncated).toBe(true)
    const crossing = transcriptPromptText(
      `${'x'.repeat(16_380)}-----BEGIN PRIVATE KEY-----\n${'MIIEsecretmaterial'.repeat(200)}\n-----END PRIVATE KEY-----`
    )
    expect(crossing.textTruncated).toBe(true)
    expect(crossing.text).not.toContain('MIIE')
    expect(crossing.text.endsWith('[sec')).toBe(true)
  })

  test('filters nested payload strings, redacts secret-named keys and withholds private classes', () => {
    const original = runtimeEvent({
      payload: {
        text: 'Bearer abcdefghijk /Users/alice/private \u0001',
        attachment: {
          name: 'safe',
          access_token: 'raw-token',
          refreshToken: 'raw-refresh',
          'x-api-key': 'raw-key',
          credentials: 'raw-credential',
          nested: { message: 'token=raw-secret', count: 3, ok: true, nothing: null },
        },
        blocks: [{ text: 'password=hunter2' }, 'clean'],
      },
    })
    const projected = transcriptEvent(original)
    expect(projected).not.toBe(original)
    expect(projected.payload).toEqual({
      text: 'Bearer [secret redacted] ~/private ',
      attachment: {
        name: 'safe',
        access_token: '[secret redacted]',
        refreshToken: '[secret redacted]',
        'x-api-key': '[secret redacted]',
        credentials: '[secret redacted]',
        nested: { message: '[secret redacted]', count: 3, ok: true, nothing: null },
      },
      blocks: [{ text: '[secret redacted]' }, 'clean'],
    })
    expect(JSON.stringify(projected)).not.toContain('raw-')
    expect(JSON.stringify(projected)).not.toContain('hunter2')
    expect((original.payload as { text: string }).text).toContain('abcdefghijk')
    for (const classification of ['credential', 'restricted_local'] as const) {
      const privateEvent = runtimeEvent({ classification, payload: { text: 'hidden' } })
      expect(transcriptEvent(privateEvent)).toEqual({ ...privateEvent, payload: {} })
    }
  })

  test('huge payloads avoid per-character string rebuilds and per-character UTF-8 encoding', () => {
    const huge = 'a81bc81b-dead-4e5d-abff-90865d1e13b1-\t\u0001line\n'.repeat(40_000)
    const filtered = countOperations(() => filteredTranscriptText(huge))
    expect(filtered.value).toBe(huge.replaceAll('\u0001', ''))
    expect(filtered.counts.codePointAtCalls).toBeLessThanOrEqual(1_000)
    expect(filtered.counts.regexReplaceCalls).toBeLessThanOrEqual(7)
    expect(filtered.counts.regexReplaceChars).toBeLessThanOrEqual(7 * huge.length)

    const prompt = countOperations(() => transcriptPromptText(huge))
    expect(prompt.value.textTruncated).toBe(true)
    expect(new TextEncoder().encode(prompt.value.text).byteLength).toBeLessThanOrEqual(16_384)
    expect(prompt.counts.codePointAtCalls).toBeLessThanOrEqual(16_385)
    expect(prompt.counts.textEncodeCalls).toBeLessThanOrEqual(1)
    expect(prompt.counts.regexReplaceCalls).toBeLessThanOrEqual(7)
    expect(prompt.counts.regexReplaceChars).toBeLessThanOrEqual(7 * huge.length)
  })
})
