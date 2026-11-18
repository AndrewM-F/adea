// The E2E lane's specs: every `*.spec.ts` under apps/web/e2e, found when the lane runs, so a new
// spec (or one the test-suite overlay adds, such as the tour/ walk) runs the night it lands without
// anyone listing it. The only specs left out are named below with the reason, and each one is
// meant to leave this list: E2E_NOT_IN_LANE may only shrink (scripts/test-suite-boundary.test.ts).
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const E2E_DIR = 'apps/web/e2e'

const neverRun = 'never ran in the lane; fails on main and is being fixed before it joins'
const needsDevServer =
  'imports modules from the Vite dev server (/@fs); joins with the dev-server project once fixed'
const needsRuntime = 'needs a real desktop runtime binary, which the Linux e2e image does not have'

/** Specs the lane does not run yet, each with why. */
export const E2E_NOT_IN_LANE = {
  'apps/web/e2e/agent-session-dev.spec.ts': needsDevServer,
  'apps/web/e2e/agent-view-a11y-audit.spec.ts': neverRun,
  'apps/web/e2e/agent-view-local.spec.ts':
    'every test skips itself without a local agent runtime; needs a lane that provides one',
  'apps/web/e2e/chat-canvas.spec.ts': neverRun,
  'apps/web/e2e/chat-view-visual.spec.ts': `${neverRun} (its Linux screenshots differ)`,
  'apps/web/e2e/chat-view.spec.ts': needsDevServer,
  'apps/web/e2e/conventional-workspace.spec.ts':
    'only its event-listener probe runs (selected by line in e2e-playwright.mjs); the rest never ran',
  'apps/web/e2e/desktop-dev-no-runtime.spec.ts': neverRun,
  'apps/web/e2e/desktop-first-run-entry.spec.ts': neverRun,
  'apps/web/e2e/desktop-first-run-fit.spec.ts': neverRun,
  'apps/web/e2e/desktop-menus-fit.spec.ts': needsDevServer,
  'apps/web/e2e/desktop-real-runtime-keyring.spec.ts': needsRuntime,
  'apps/web/e2e/desktop-real-runtime.spec.ts': needsRuntime,
  'apps/web/e2e/desktop-start-surface.spec.ts': needsDevServer,
  'apps/web/e2e/desktop-window-fit.spec.ts': needsDevServer,
  'apps/web/e2e/dev-editor-preferences.spec.ts': neverRun,
  'apps/web/e2e/dev-files-window.spec.ts': needsDevServer,
  'apps/web/e2e/dev-resources-sheet.spec.ts': neverRun,
  'apps/web/e2e/dev-source-control-pane.spec.ts': needsDevServer,
  'apps/web/e2e/dev-view-a11y-certification.spec.ts': neverRun,
  'apps/web/e2e/dev-view-terminal-pane.spec.ts':
    'a resource 404 on its harness page fails its console check in CI shards only',
  'apps/web/e2e/dev-view-terminal-webgl.spec.ts': neverRun,
  'apps/web/e2e/device-local-agent-view-switch.spec.ts': neverRun,
  'apps/web/e2e/group-audience.spec.ts': neverRun,
  'apps/web/e2e/lead-turn-controls.spec.ts':
    'loads its harness from the dev server; move it to helpers/app-harness-test or the dev-server list',
  'apps/web/e2e/message-composer.spec.ts': neverRun,
  'apps/web/e2e/native-session-inventory-auth-rotation.spec.ts': neverRun,
  'apps/web/e2e/native-session-inventory-caller.spec.ts': neverRun,
  'apps/web/e2e/native-session-inventory.spec.ts': needsDevServer,
  'apps/web/e2e/plugins-catalog.spec.ts': needsDevServer,
  'apps/web/e2e/remote-child-dev.spec.ts': needsDevServer,
  'apps/web/e2e/repo-registry-panel.spec.ts': needsDevServer,
  'apps/web/e2e/task-board-accessibility.spec.ts': neverRun,
  'apps/web/e2e/workspace-accent-selector.spec.ts': needsDevServer,
  'apps/web/e2e/workspace-deletion.spec.ts': needsDevServer,
  'apps/web/e2e/workspace-empty.spec.ts': needsDevServer,
  'apps/web/e2e/workspace-lead-setup.spec.ts': neverRun,
  'apps/web/e2e/workspace-navigation-race.spec.ts': needsDevServer,
  'apps/web/e2e/workspace-persistence-multitab.spec.ts': neverRun,
  'apps/web/e2e/workspace-portable-settings.spec.ts': needsDevServer,
  'apps/web/e2e/workspace-reorder.spec.ts': neverRun,
  'apps/web/e2e/workspace-selection-deep-links.spec.ts': neverRun,
}

/** Every spec file under apps/web/e2e, as repository paths, sorted. Snapshot folders hold none. */
export function e2eSpecFiles(root = '.') {
  const dir = resolve(root, E2E_DIR)
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
    .map((entry) =>
      relative(resolve(root), join(entry.parentPath, entry.name)).replaceAll('\\', '/')
    )
    .toSorted()
}

/** The specs the E2E lane runs: every spec file except those E2E_NOT_IN_LANE names. */
export function e2eLaneSpecs(root = '.') {
  return e2eSpecFiles(root).filter((spec) => !(spec in E2E_NOT_IN_LANE))
}
