import assert from 'node:assert/strict'
import { resolve } from 'node:path'

export const SIM_NATIVE_SHELL_ORIGIN = 'http://127.0.0.1:4789'

/** The part of `fetch` this check uses, so a test can answer without a network. */
export type FetchLike = (url: URL) => Promise<Response>

export async function verifySimHostLive(
  origin: string,
  expectedParent: string,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  const root = new URL(origin)
  const parent = new URL(expectedParent)
  if (root.protocol !== 'https:' || root.origin !== origin) {
    throw new Error('SIM_ORIGIN must be a canonical HTTPS origin')
  }
  if (parent.protocol !== 'https:' || parent.origin !== expectedParent) {
    throw new Error('EXPECTED_PARENT_ORIGIN must be a canonical HTTPS origin')
  }

  const frame = await fetchImpl(new URL('/frame', root))
  assert.equal(frame.status, 200, 'the deployed hosted frame should load')
  const directives = (frame.headers.get('content-security-policy') ?? '')
    .split(';')
    .map((value) => value.trim().split(/\s+/))
  const ancestors = directives.find(([name]) => name === 'frame-ancestors')?.slice(1) ?? []
  assert.deepEqual(
    ancestors,
    [expectedParent, SIM_NATIVE_SHELL_ORIGIN],
    'the frame must allow only the exact test parent and packaged desktop origin'
  )
  assert.equal(frame.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(frame.headers.get('x-content-type-options'), 'nosniff')

  const privateAsset = await fetchImpl(new URL('/assets/agent-sim/engine.js', root))
  assert.equal(privateAsset.status, 401, 'an unauthenticated export request must be denied')
  assert.equal(privateAsset.headers.get('cache-control'), 'private, no-store')
  assert.equal(await privateAsset.arrayBuffer().then((bytes) => bytes.byteLength), 0)
}

export async function main(
  argv: readonly string[],
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = console.log
): Promise<void> {
  const [origin, expectedParent] = argv
  if (!origin || !expectedParent) {
    throw new Error(
      'usage: node scripts/checks/check-sim-host-live.ts SIM_ORIGIN EXPECTED_PARENT_ORIGIN'
    )
  }
  await verifySimHostLive(origin, expectedParent, fetchImpl)
  log('Hosted frame is live; unauthenticated engine access is denied.')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main(process.argv.slice(2))
}
