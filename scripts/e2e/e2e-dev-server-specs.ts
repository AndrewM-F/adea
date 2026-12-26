// Specs that need the app's Vite dev server itself (`/@fs/...` imports, `/src/...` stylesheets,
// or DEV-only fixtures), so they cannot run against the e2e build. With E2E_SERVER=build (CI) they
// run in playwright.config.ts's `dev-server` project, against a dev server that starts only in a run
// that includes one of them, and scripts/e2e/e2e-playwright.ts keeps them together in one shard so a
// train car boots that dev server once.
export const E2E_DEV_SERVER_SPECS: readonly string[] = [
  // Their harnesses are served by the dev server, not the bundled harness build
  // (scripts/checks/test-suite-boundary.test.ts): dev-add-project and workspace-updates count the dev
  // server's own module requests, and the other four fail on the bundled build.
  'apps/web/e2e/dev-add-project.spec.ts',
  'apps/web/e2e/workspace-updates.spec.ts',
  'apps/web/e2e/chat-transcript-composition.spec.ts',
  // The Chat Canvas harness is guarded by import.meta.env.DEV in workspace navigation.
  'apps/web/e2e/chat-canvas.spec.ts',
  'apps/web/e2e/source-control-app.spec.ts',
  'apps/web/e2e/source-control-shell.spec.ts',
  'apps/web/e2e/workspace-navigation-presentation.spec.ts',
  // Bundled harnesses that still import a module from the dev server beside them (the desktop
  // bridge, the thread-title and launch-selection stores) or link its compiled globals.css.
  'apps/web/e2e/dev-add-project-bridge-fallback.spec.ts',
  'apps/web/e2e/dev-session-chat.spec.ts',
  'apps/web/e2e/dev-browser-pane.spec.ts',
  // Its no-session harness page links the dev server's compiled globals.css for the theme tokens.
  'apps/web/e2e/dev-view-runtime-terminal.spec.ts',
  // Fixture pages the dev server compiles from apps/web/test (`/test/...tsx`).
  'apps/web/e2e/native-session-inventory.spec.ts',
  'apps/web/e2e/native-session-inventory-caller.spec.ts',
  // ...and swaps dev-server source modules (`/src/...`) for fixtures by their dev-server URL.
  'apps/web/e2e/native-session-inventory-auth-rotation.spec.ts',
  // Supplies the one value the web server leaves empty in the desktop runtime module it serves.
  'apps/web/e2e/desktop-signed-in-start.spec.ts',
  'apps/web/e2e/desktop-sign-in-handoff.spec.ts',
  'apps/web/e2e/workspace-persistence-multitab.spec.ts',
  'apps/web/e2e/toast-retention.spec.ts',
  // Imports the router module the dev server loaded, by its dev-server URL, to replay the race.
  'apps/web/e2e/workspace-navigation-race.spec.ts',
  // Swaps workspace-ui's machine-relay module for a simulated machine by its dev-server URL.
  'apps/web/e2e/machines-and-sessions.spec.ts',
  // Mounts the Agent view harness from the dev server (`/@fs/...`) beside a Bun sidecar that runs
  // the shell's local agent on the pinned Pi host.
  'apps/web/e2e/agent-view-local.spec.ts',
]
