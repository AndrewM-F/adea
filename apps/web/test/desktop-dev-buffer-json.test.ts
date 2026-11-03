import { describe, expect, test } from 'bun:test'

import { reviveBufferJson } from '../src/lib/desktop-dev-runtime'

describe('desktop dev reply bytes', () => {
  test('a JSON-serialized Buffer becomes a Uint8Array wherever it sits in a reply', () => {
    const reply = reviveBufferJson({
      ok: true,
      value: {
        entry: { kind: 'file' },
        bytes: { type: 'Buffer', data: [35, 32, 101, 50, 101] },
        eof: true,
      },
    })
    const bytes = reply.value.bytes as unknown
    expect(bytes instanceof Uint8Array).toBe(true)
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('# e2e')
    expect(reply.value.eof).toBe(true)
  })

  test('only an exact Buffer shape is converted', () => {
    const odd = { type: 'Buffer', data: [1, 2], extra: true }
    expect(reviveBufferJson({ odd }).odd).toEqual(odd)
    expect(reviveBufferJson({ a: { type: 'Buffer', data: [999] } }).a).toEqual({
      type: 'Buffer',
      data: [999],
    })
    expect(reviveBufferJson({ type: 'file', data: [1] })).toEqual({ type: 'file', data: [1] })
    expect(reviveBufferJson(null)).toBeNull()
    expect(reviveBufferJson('text')).toBe('text')
  })

  test('walks arrays', () => {
    const list = reviveBufferJson([{ type: 'Buffer', data: [1] }, 'x'])
    expect(list[0] instanceof Uint8Array).toBe(true)
    expect(list[1]).toBe('x')
  })
})
