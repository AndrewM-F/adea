// Content-key recovery (design: project files adea/content-key-recovery/DESIGN.md). Pins a gap on
// the #1932 head: the relay stores any well-formed wrap without checking the primary's signature
// and keeps only the newest 8 versions per recipient, so a forged high version evicts real ones.
// This test flips once the relay verifies wraps against the stored keyring (design step S2).
import { expect, test } from 'bun:test'
import { handleRelayObjectRequest, PiDeviceRelayHub } from '../src/server/pi-device-relay'

function memoryStorage(stored: Map<string, unknown>) {
  return {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => {
      stored.set(key, structuredClone(value))
    },
    delete: async (key: string) => stored.delete(key),
    list: async ({ prefix }: { prefix: string }) =>
      new Map(
        [...stored.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, structuredClone(value)])
      ),
  }
}

const accept = () => ({ client: {}, server: { send() {}, close() {} } })

test("GAP: unsigned wraps with high versions evict a recipient's real wraps", async () => {
  const hub = new PiDeviceRelayHub(
    {
      getWebSockets: () => [],
      acceptWebSocket: () => {},
      storage: memoryStorage(new Map()),
    } as never,
    1_000,
    () => 0
  )
  const workspace = 'wsp_content'
  const laptop = `dpk_${'b'.repeat(32)}`
  const publish = (wraps: unknown[]) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid/content-keys?workspace=${workspace}`, {
        method: 'POST',
        body: JSON.stringify({ wraps }),
      }),
      accept as never
    )
  const wrap = (ckv: number, ciphertext: string) => ({
    wrapVersion: 1,
    workspaceId: workspace,
    ckv,
    recipientKeyId: laptop,
    ciphertext,
  })
  // What the primary published: versions 1..3, signed (signature elided; the relay never looks).
  expect((await publish([1, 2, 3].map((ckv) => wrap(ckv, `primary-${ckv}`)))).status).toBe(204)
  // Anyone who reaches this route (runtime.invoke on the workspace) sends 8 forged versions.
  const forged = Array.from({ length: 8 }, (_, index) => wrap(1_000 + index, 'forged'))
  expect((await publish(forged)).status).toBe(204)
  const read = await handleRelayObjectRequest(
    hub,
    new Request(`https://pi-device-relay.invalid/content-keys?recipient=${laptop}`),
    accept as never
  )
  const kept = ((await read.json()) as { wraps: { ckv: number; ciphertext: string }[] }).wraps
  expect(kept).toHaveLength(8)
  expect(kept.every((entry) => entry.ciphertext === 'forged')).toBe(true)
})
