// The ACP adapter a harness without its own ACP mode runs behind (Pi's `pi-acp`).
//
// Found like a harness executable: a filesystem probe, never a spawn. An adapter that resolves to a
// JavaScript file (an npm bin is a link to its `dist/index.js`) runs under Adea's own Bun, since a
// GUI launch's PATH often has no Node for the file's `#!/usr/bin/env node` line.
import { isolatedBunArgs } from '../../isolated-bun'
import type { HarnessAcpAdapterSpec } from './families'
import { resolveExecutable, type DiscoveryEnv, type PathProbe } from './probe'

export type ResolvedAcpAdapter =
  | Readonly<{ found: true; argv: readonly string[]; label: string }>
  | Readonly<{ found: false }>

const SCRIPT = /\.(?:c|m)?js$/

export function resolveAcpAdapter(options: {
  adapter: HarnessAcpAdapterSpec
  env: DiscoveryEnv
  probe: PathProbe
  /** The runtime a script adapter runs under; Adea's own Bun. */
  runtime: string
}): ResolvedAcpAdapter {
  const { adapter, env, probe, runtime } = options
  const resolved = resolveExecutable({ spec: adapter, env, probe })
  const name = adapter.executableNames[0] ?? 'adapter'
  if (resolved.found) {
    return {
      found: true,
      argv: SCRIPT.test(resolved.identity)
        ? [runtime, ...isolatedBunArgs(), resolved.identity]
        : [resolved.identity],
      label: resolved.label,
    }
  }
  // An explicit override that is missing is not replaced by a guess.
  if (env[adapter.envOverride]) return { found: false }
  const home = env.HOME
  if (!home) return { found: false }
  for (const script of adapter.scripts) {
    const candidate = `${home}/${script}`
    let present: boolean
    try {
      present = probe.isRegularFile(candidate)
    } catch {
      continue
    }
    if (!present) continue
    const identity = probe.realPath(candidate)
    if (identity === null) continue
    return { found: true, argv: [runtime, ...isolatedBunArgs(), identity], label: `${name} (home)` }
  }
  return { found: false }
}
