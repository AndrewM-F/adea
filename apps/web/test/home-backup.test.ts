import { expect, test } from 'bun:test'
import { createHomeBackupService } from '../src/lib/home-backup'

/** The most the shell takes in one call. */
const CALL_MAX_BYTES = 256 * 1024

function shell(answer: (args: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = []
  const service = createHomeBackupService(async (cmd, args) => {
    expect(Buffer.byteLength(JSON.stringify({ cmd, args }))).toBeLessThan(CALL_MAX_BYTES)
    calls.push(args)
    return answer(args) as never
  })
  return { calls, service }
}

test('a backup larger than one call reaches the shell whole', async () => {
  const { calls, service } = shell(() => ({ ok: true, data: null }))
  // Every character escaped is the largest a part can be.
  const file = '"'.repeat(700_001)
  await service.restore('w1', 'correct horse battery', file)
  const sent = calls.slice(0, -1)
  expect(sent.length).toBeGreaterThan(1)
  expect(sent.map(({ part }) => part)).toEqual(sent.map((_, index) => index))
  expect(sent.map(({ content }) => content).join('') === file).toBe(true)
  expect(sent.some((args) => 'passphrase' in args)).toBe(false)
  expect(calls.at(-1)).toEqual({
    operation: 'restore',
    workspaceId: 'w1',
    passphrase: 'correct horse battery',
  })
})

test('a refused part ends the restore, and a file that is no backup is never sent', async () => {
  const { calls, service } = shell(() => ({ ok: false, code: 'too_large' }))
  expect(await service.restore('w1', 'correct horse battery', 'x'.repeat(500_000))).toEqual({
    ok: false,
    code: 'too_large',
  })
  expect(calls).toHaveLength(1)
  expect(await service.restore('w1', 'correct horse battery', 'é')).toEqual({
    ok: false,
    code: 'invalid',
  })
  expect(calls).toHaveLength(1)
})
