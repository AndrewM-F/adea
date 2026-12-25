import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'

for (const platform of ['darwin', 'linux'])
  test(`boot selects the qualified backend on ${platform}`, () => {
    const vault = new URL('../shell/src/dev-runtime/vault.ts', import.meta.url).href
    const boot = new URL('../shell/src/bun/boot-credential-store.ts', import.meta.url).href
    const script = `
    import { createBunSecretsVaultKeyStore } from ${JSON.stringify(vault)};
    import { resolveBootCredentialStore } from ${JSON.stringify(boot)};
    process.platform = ${JSON.stringify(platform)};
    const key = Buffer.alloc(32, 7);
    let nativeCalls = 0, explicitCalls = 0, writes = 0;
    let slotMatches = true;
    const checkSlot = (service, account) => {
      if (service !== 'com.adea.desktop.dev-runtime' || account !== 'master-key-v1') slotMatches = false;
    };
    const native = {
      get: async ({ service, name }) => { nativeCalls++; checkSlot(service, name); return key.toString('base64'); },
      set: async ({ service, name }) => { checkSlot(service, name); writes++; },
    };
    const explicit = {
      get: async ({ service, name }) => { explicitCalls++; checkSlot(service, name); return key.toString('base64'); },
      set: async ({ service, name }) => { checkSlot(service, name); writes++; },
    };
    Bun.secrets = native;
    const legacy = {
      get: (service, account) => { checkSlot(service, account); return Buffer.from(key); },
      set: (service, account) => { checkSlot(service, account); writes++; },
      delete: () => { writes++; },
    };
    const selected = await createBunSecretsVaultKeyStore({ legacyStore: legacy, runtimeVersion: '1.4.4' });
    const resolved = await resolveBootCredentialStore({ legacyStore: legacy, runtimeVersion: '1.4.4' });
    const injected = await createBunSecretsVaultKeyStore({ legacyStore: legacy, secrets: explicit, runtimeVersion: '1.4.4' });
    const injectedBoot = await resolveBootCredentialStore({ legacyStore: legacy, secrets: explicit, runtimeVersion: '1.4.4' });
    const resolvedMatches = resolved.store.get('com.adea.desktop.dev-runtime', 'master-key-v1').equals(key);
    const injectedMatches = injected.get('com.adea.desktop.dev-runtime', 'master-key-v1').equals(key) &&
      injectedBoot.store.get('com.adea.desktop.dev-runtime', 'master-key-v1').equals(key);
    process.stdout.write(JSON.stringify({ nativeCalls, explicitCalls, writes, slotMatches,
      usesLegacy: selected === legacy, degraded: resolved.degraded || injectedBoot.degraded,
      resolvedMatches, injectedMatches }));
  `
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 })
    if (result.status !== 0) throw new Error(result.stderr)
    expect(JSON.parse(result.stdout)).toEqual({
      nativeCalls: platform === 'darwin' ? 0 : 2,
      explicitCalls: 2,
      writes: 0,
      slotMatches: true,
      usesLegacy: platform === 'darwin',
      degraded: false,
      resolvedMatches: true,
      injectedMatches: true,
    })
  })

// Linux and Windows keep the vault key only in the OS keyring (Secret Service, Credential Manager): no legacy slot to seed, no file, and no
// replacement key when the keyring cannot answer.
function onPlatform(platform: string, body: string): Record<string, unknown> {
  const boot = new URL('../shell/src/bun/boot-credential-store.ts', import.meta.url).href
  const script = `
    import { resolveBootCredentialStore } from ${JSON.stringify(boot)};
    process.platform = ${JSON.stringify(platform)};
    const slot = new Map();
    let sets = 0;
    const keyring = (fail) => ({
      get: async ({ service, name }) => { if (fail === 'get') throw new Error('Object does not exist'); return slot.get(service + name) ?? null },
      set: async ({ service, name, value }) => { if (fail === 'set') throw new Error('locked'); if (!name.endsWith('.unlock-check')) sets++; slot.set(service + name, value) },
      delete: async ({ service, name }) => slot.delete(service + name),
    });
    const read = (resolved, service = 'com.adea.desktop.dev-runtime', account = 'master-key-v1') => { try { return resolved.store.get(service, account)?.length ?? null } catch (error) { return error.code } };
    const out = {};
    ${body}
    process.stdout.write(JSON.stringify(out));
  `
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 })
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

for (const platform of ['linux', 'win32'])
  test(`on ${platform} a fresh install keeps one generated key in the keyring and finds it again`, () => {
    expect(
      onPlatform(
        platform,
        `
    const first = await resolveBootCredentialStore({ secrets: keyring(), runtimeVersion: '1.4.4' });
    const second = await resolveBootCredentialStore({ secrets: keyring(), runtimeVersion: '1.4.4' });
    out.degraded = [first.degraded, second.degraded];
    out.lengths = [read(first), read(second)];
    // The device seed lives in the same keyring: present at boot, so nothing writes it later.
    out.seed = [read(first, 'com.adea.desktop.pi-device', 'node-seed-v1'), read(second, 'com.adea.desktop.pi-device', 'node-seed-v1')];
    out.sameKey = first.store.get('com.adea.desktop.dev-runtime', 'master-key-v1').equals(second.store.get('com.adea.desktop.dev-runtime', 'master-key-v1'));
    out.sets = sets;
    out.left = [...slot.keys()].filter((name) => name.endsWith('.unlock-check'));
  `
      )
    ).toEqual({
      degraded: [false, false],
      lengths: [32, 32],
      seed: [32, 32],
      sameKey: true,
      sets: 2,
      left: [],
    })
  })

for (const platform of ['linux', 'win32'])
  test(`on ${platform} a keyring that cannot answer fails closed and never generates a key`, () => {
    expect(
      onPlatform(
        platform,
        `
    for (const fail of ['get', 'set']) {
      const resolved = await resolveBootCredentialStore({ secrets: keyring(fail), runtimeVersion: '1.4.4' });
      out[fail] = [resolved.degraded, resolved.reason, read(resolved)];
    }
    // Bun.secrets absent (an older runtime): same answer, nothing generated.
    Bun.secrets = undefined;
    const none = await resolveBootCredentialStore({ runtimeVersion: '1.4.4' });
    out.none = [none.degraded, read(none)];
    out.sets = sets;
  `
      )
    ).toEqual({
      get: [true, 'the OS credential store is unavailable', 'auth_required'],
      set: [true, 'the OS credential store is unavailable', 'auth_required'],
      none: [true, 'auth_required'],
      sets: 0,
    })
  })

test('a platform with no vault store of its own still degrades instead of using a file', () => {
  expect(
    onPlatform(
      'freebsd',
      `
    Bun.secrets = undefined;
    const resolved = await resolveBootCredentialStore({ runtimeVersion: '1.4.4' });
    out.state = [resolved.degraded, read(resolved)];
  `
    )
  ).toEqual({ state: [true, 'auth_required'] })
})
