// Content-key recovery (design: project files adea/content-key-recovery/DESIGN.md, gap G5): the
// relay checks every wrap against the stored keyring (design step S2), so a forged high version no
// longer evicts the real ones from the newest 8 kept per recipient.
import { expect, test } from 'bun:test'
import { contentKeyRelay, keyHolder, primaryKeyring, signedWrap } from './helpers/content-key-relay'

test("unsigned wraps with high versions do not evict a recipient's real wraps", async () => {
  const relay = contentKeyRelay()
  const primary = await keyHolder('rnr_01JABCDEF0123456789ABCDEFH')
  const laptop = await keyHolder('rnr_01JABCDEF0123456789ABCDEFJ')
  const keyring = await primaryKeyring(primary, 1, [laptop.entry])
  await relay.keep(keyring)
  const real = await Promise.all([3, 2, 1].map((ckv) => signedWrap(keyring, primary, laptop, ckv)))
  expect(await relay.publish(real)).toBe(204)
  // Anyone who reaches this route (runtime.invoke on the workspace) sends 8 forged versions.
  const forged = Array.from({ length: 8 }, (_, index) => ({ ...real[0]!, ckv: 1_000 + index }))
  expect(await relay.publish(forged)).toBe(403)
  expect(await relay.read(laptop.signing.keyId)).toEqual(real)
})
