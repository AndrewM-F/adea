// Builds the single UI the desktop shell serves: the web app's TanStack Start
// SPA output (`apps/web/dist-desktop/client`). There is no desktop-only client
// build. The cloud origin is validated here against the canonical
// `cloud-config.ts` value and injected into the web build, so every origin
// consumer in the desktop lane derives from one literal.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DESKTOP_TARGET_FILE, desktopBuildTarget, serializeDesktopTarget } from './cloud-config.ts'

const here = import.meta.dir
const repositoryRoot = dirname(dirname(dirname(here)))
const webRoot = join(repositoryRoot, 'apps', 'web')

// Release builds (ADEA_DESKTOP_RELEASE_BUILD=true, set by the production
// release or exact-head draft qualification workflow) default to the hosted
// origin. Only the production release workflow can publish the resulting
// artifact. Every other build targets the local dev server unless a hosted
// origin is named and explicitly allowed. The one decision is recorded next
// to the client (DESKTOP_TARGET_FILE), so the shell that serves this client,
// packaged or not, reads it instead of inferring it.
const target = desktopBuildTarget({
  explicit: process.env.VITE_ADEA_CLOUD_ORIGIN ?? process.env.ADEA_CLOUD_ORIGIN,
  release: process.env.ADEA_DESKTOP_RELEASE_BUILD === 'true',
  allowHosted: process.env.ADEA_ALLOW_HOSTED_CLOUD,
})

function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: Readonly<Record<string, string | undefined>> } = {}
): void {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// The web bundle reads the `dist` of the workspace packages that ship no Solid
// source, and the shell bundled after this client (and its typecheck) reads its
// own dependencies' `dist`; those are built first. The Solid packages' library
// builds serve tests only, so this lane leaves them out (scripts/orchestration/orch-graph.ts).
run('bun', ['run', 'build:desktop-client-deps'], { cwd: repositoryRoot })
run('bun', ['run', 'desktop:build'], {
  cwd: webRoot,
  env: { ...process.env, ADEA_DESKTOP_CLOUD_ORIGIN: target.cloudOrigin },
})
const clientRoot = join(webRoot, 'dist-desktop', 'client')
mkdirSync(clientRoot, { recursive: true })
writeFileSync(join(clientRoot, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))
run(
  'node',
  ['scripts/checks/check-desktop-sim-payload.ts', '--client', 'apps/web/dist-desktop/client'],
  {
    cwd: repositoryRoot,
  }
)
run(
  'node',
  ['scripts/checks/check-client-css-urls.ts', '--client', 'apps/web/dist-desktop/client'],
  {
    cwd: repositoryRoot,
  }
)
// The desktop budget gate: the client policy checks, the workspace graph invariants and the
// measured caps in scripts/build/client-bundle-budgets.ts. Every desktop client build runs it,
// so the e2e lane's headless shell and the release lane enforce it too.
run('bun', ['run', 'start:check-desktop-bundle'], { cwd: webRoot })
console.log(
  `desktop client: ${clientRoot} (${target.mode} build, cloud origin ${target.cloudOrigin})`
)
