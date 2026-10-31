import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import {
  assertPinnedNativeInputs,
  INPUTS,
  UPSTREAM_COMMIT,
} from '../shell/scripts/check-acceptance-native-source.mjs'

test('native source provenance refuses changed commits, dirty checkouts and changed inputs', () => {
  expect(() => assertPinnedNativeInputs(UPSTREAM_COMMIT, '', INPUTS)).not.toThrow()
  expect(() => assertPinnedNativeInputs('other', '', INPUTS)).toThrow('wrong Electrobun')
  expect(() => assertPinnedNativeInputs(UPSTREAM_COMMIT, ' M package/build.ts', INPUTS)).toThrow(
    'must be clean'
  )
  expect(() =>
    assertPinnedNativeInputs(UPSTREAM_COMMIT, '', { ...INPUTS, 'package/build.ts': 'wrong' })
  ).toThrow('digest mismatch')
  expect(() =>
    assertPinnedNativeInputs(UPSTREAM_COMMIT, '', {
      ...INPUTS,
      'package/src/core/main.zig': 'wrong',
    })
  ).toThrow('digest mismatch')
})

test('canary is compile-time opt-in and separately refuses without exact runtime admission', () => {
  const patch = readFileSync(
    join(import.meta.dir, '../shell/patches/electrobun-2.0.5-acceptance-native.patch'),
    'utf8'
  )
  expect(patch).toContain(
    '#if defined(ADEA_ISOLATED_CANARY) && (!defined(ADEA_ISOLATED_ACCEPTANCE) || ADEA_ISOLATED_CANARY != 1)'
  )
  expect(patch).toContain('canaryBuild !== undefined && canaryBuild !== "1"')
  expect(patch).toContain('canaryBuild === "1" ? ["-DADEA_ISOLATED_CANARY=1"] : []')
  const gate = patch.slice(
    patch.indexOf('+static void adeaAcceptancePrepare()'),
    patch.indexOf('+// Acceptance confines main-frame')
  )
  expect(gate).toContain('#ifndef ADEA_ISOLATED_CANARY\n+    adeaAcceptanceRefuse();\n+#else')
  expect(gate).toContain('getenv("ADEA_INSTALLED_CANARY_ADMITTED")')
  expect(gate).toContain('!admitted || strcmp(admitted, "1") != 0')
  expect(gate).toContain('if (!adeaAcceptanceShellPort(shellPort)) adeaAcceptanceRefuse()')
  expect(gate.indexOf('adeaAcceptanceVerifyLease(')).toBeLessThan(
    gate.indexOf('ADEA_INSTALLED_CANARY_ADMITTED')
  )
  expect(gate.indexOf('ADEA_INSTALLED_CANARY_ADMITTED')).toBeLessThan(
    gate.indexOf('g_adeaAcceptanceCEFRoot =')
  )
  expect(patch).toContain("*p < '0' || *p > '9' || ++length > 5")
  expect(patch).toContain('parsed < 1 || parsed > 65535')
})

test('acceptance CEF disables remote debugging and strips all remote debugging switches', () => {
  const patch = readFileSync(
    join(import.meta.dir, '../shell/patches/electrobun-2.0.5-acceptance-native.patch'),
    'utf8'
  )
  expect(patch).toContain('settings.command_line_args_disabled = true;')
  expect(patch).toContain('settings.remote_debugging_port = 0;')
  expect(patch).toContain('g_remoteDebugPort = 0;')
  for (const name of [
    'remote-debugging-port',
    'remote-debugging-pipe',
    'remote-debugging-address',
  ]) {
    expect(patch).toContain(`command_line->RemoveSwitch("${name}")`)
  }
  expect(patch).toMatch(
    /settings\.remote_debugging_port = 0;[\s\S]*?#else\n@@ -7111,0 \+7398 @@\n\+#endif/
  )
})

test('acceptance refuses the appdata protocol Electrobun 2.0.5 added', () => {
  const patch = readFileSync(
    join(import.meta.dir, '../shell/patches/electrobun-2.0.5-acceptance-native.patch'),
    'utf8'
  )
  expect(patch).toContain('+  if (allowAppDataProtocol) adeaAcceptanceRefuse();')
  // The reader itself refuses, so no view can reach the real Application Support.
  expect(patch).toMatch(
    /@@ -808,0 \+[\d,]+ @@\n\+#ifdef ADEA_ISOLATED_ACCEPTANCE\n[^@]*adeaAcceptanceRefuse\(\);\n\+#endif/
  )
})
