// What a Worker isolate evaluates before it serves its first request: the modules the entry
// reaches through static imports. Every one of them runs at startup, for every request kind, so
// code that only one path needs is imported dynamically on that path instead.
//
// The walk follows the app's own relative imports and records the packages they name. It reads
// source, so it needs no build. Lane: bun test apps/web/test/worker-startup-graph.test.ts

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const entry = join(import.meta.dir, '../src/start/worker.ts')
const transpiler = new Bun.Transpiler({ loader: 'tsx' })

function resolveRelative(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier)
  return [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile()
  )
}

/** Modules and packages the entry reaches by static imports alone. */
function staticGraph(start: string) {
  const modules = new Set<string>()
  const packages = new Set<string>()
  const pending = [start]
  while (pending.length > 0) {
    const file = pending.pop()!
    if (modules.has(file)) continue
    modules.add(file)
    // A stylesheet the router's root route names is an asset, not a module with imports.
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) continue
    const source = readFileSync(file, 'utf8')
    const loader = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.mjs') ? 'js' : 'ts'
    const imports = new Bun.Transpiler({ loader }).scanImports(source)
    for (const { kind, path } of imports) {
      if (kind !== 'import-statement') continue
      if (path.startsWith('.')) {
        const target = resolveRelative(file, path)
        if (target) pending.push(target)
      } else {
        packages.add(path)
      }
    }
  }
  return { modules, packages }
}

describe('Worker startup graph', () => {
  test('the entry is parsed by the walk', () => {
    expect(transpiler.scanImports(readFileSync(entry, 'utf8')).length).toBeGreaterThan(0)
    expect(staticGraph(entry).modules.size).toBeGreaterThan(5)
  })

  // adea#292: Start imports the router lazily, so a fresh isolate evaluated the whole route tree
  // inside its first request's 10 ms CPU budget. The entry imports it statically instead, so that
  // work runs at isolate startup, which has its own limit.
  test('the router and its route tree are evaluated at startup, not in the first request', () => {
    const { modules } = staticGraph(entry)
    expect([...modules].some((file) => file.endsWith('/start/router.tsx'))).toBe(true)
    expect([...modules].some((file) => file.endsWith('/start/routeTree.gen.ts'))).toBe(true)
  })

  test('the Control Plane contract schemas load on the relay path, not at startup', () => {
    // The relay connect verifier is the only entry path that needs `@adea-ai/contracts`, and
    // building its schemas was about half of the startup JavaScript time (about 105 ms of
    // evaluation and 14 ms of collection, against 53 ms and none without them, locally).
    const { modules, packages } = staticGraph(entry)
    expect([...packages].filter((name) => name.startsWith('@adea-ai/contracts'))).toEqual([])
    expect([...modules].some((file) => file.endsWith('/server/pi-device-relay-connect.ts'))).toBe(
      false
    )
    expect([...modules].some((file) => file.endsWith('/server/lead-product-service-auth.ts'))).toBe(
      false
    )
  })

  test('the Control Plane SDK catalog loads on the first operation, not at startup', () => {
    // Importing `@adea-ai/sdk` re-exports the whole Control Plane contract and runtime-sdk schema
    // catalog through its index. The host loads the SDK dynamically on the first request that
    // needs a Control Plane operation, so isolate startup must not statically import it.
    const { packages } = staticGraph(entry)
    expect([...packages].filter((name) => name === '@adea-ai/sdk')).toEqual([])
    expect([...packages].filter((name) => name.startsWith('@adea-ai/contracts'))).toEqual([])
  })

  test('cold relay and device-sync handlers are evaluated on their route paths, not at startup', () => {
    // The relay protocol, lead-turn relay and SDK-backed device sync are cold paths. Their route
    // files stay in the startup route tree, but each imports its handler module dynamically inside
    // the request handler instead of evaluating it for every isolate.
    const { modules } = staticGraph(entry)
    const files = [...modules]
    expect(
      files.some((file) =>
        file.endsWith('/start/routes/api/v1/workspaces/$workspaceId/relay/background.ts')
      )
    ).toBe(true)
    expect(
      files.some((file) =>
        file.endsWith('/start/routes/api/v1/workspaces/$workspaceId/sync/$action.ts')
      )
    ).toBe(true)
    for (const cold of [
      '/server/pi-device-relay-routes.ts',
      '/server/device-sync-routes.ts',
      '/server/device-sync-authorization.ts',
      '/server/lead-turn-relay.ts',
      '/server/lead-turn-sdk-port.ts',
      '/server/lead-turn-children.ts',
    ])
      expect(files.some((file) => file.endsWith(cold))).toBe(false)
  })
})
