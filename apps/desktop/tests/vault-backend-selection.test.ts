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
