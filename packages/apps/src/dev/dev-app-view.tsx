import { useAppHost } from '@adea-ai/app-sdk/host'
// Named imports, never a namespace: a namespace use keeps every barrel export (the DEV-only
// fixtures among them) in the production Dev entry chunk.
import { createUnavailableDevRuntimeService, DevWorkspaceEntry } from '@adea-ai/dev-view'
import { browserStorage } from '@adea-ai/state/persisted-storage'
import type { Component } from 'solid-js'

import '../services'

/**
 * The Dev app's main region: the Dev workspace, with the runtime and the shell wiring from the
 * host's services and its toolbar portalled into the host's toolbar mount.
 */
export async function loadDevView(): Promise<Component> {
  // Fixture mode is DEV-only (`devE2e=preserved`). Reading the fixture workspace behind the build
  // constant lets a production build drop it from the Dev entry chunk instead of shipping dead data.
  const fixtures = import.meta.env.DEV
    ? await import('@adea-ai/dev-view/fixtures/sidebar')
    : undefined
  return function DevView() {
    const host = useAppHost()
    const shell = host.services.devWorkspace
    const fixture = import.meta.env.DEV && shell?.fixture === true
    const unavailable =
      host.services.devRuntime ??
      createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
    const runtime = fixture
      ? {
          ...unavailable,
          preferenceScope: () => ({
            accountId: '00000000-0000-4000-8000-000000000001',
            workspaceId: '00000000-0000-4000-8000-000000000002',
            runtimeNodeId: '00000000-0000-4000-8000-000000000003',
          }),
        }
      : unavailable
    // #666 render-cost case: a DEV-only URL param scales the fixture workspace so the sidebar can
    // be exercised at 1,000+ rows.
    const fixtureScale =
      import.meta.env.DEV && fixture
        ? Number(new URLSearchParams(window.location.search).get('devSidebarScale') ?? '0')
        : 0
    // A value, not a conditional prop: the Dev view reads it from event handlers (split, layout
    // saves), where a ternary prop would create an unowned computation per read.
    const projects =
      import.meta.env.DEV && fixture && fixtures
        ? fixtureScale > 1
          ? fixtures.scaleDevFixtureProjects(fixtures.devViewFixtureProjects, fixtureScale)
          : fixtures.devViewFixtureProjects
        : undefined
    const entry = shell?.entry
    return (
      <DevWorkspaceEntry
        projects={projects}
        storage={browserStorage()}
        runtime={runtime}
        toolbarMount={host.toolbarMount()}
        sidebarActionMount={entry?.sidebarActionMount}
        sidebarOpener={entry?.sidebarOpener}
        utilityOwner={entry?.utilityOwner}
        utilityHostOwnedByShell={entry?.utilityHostOwnedByShell}
        deepLinkSelection={entry?.deepLinkSelection}
        onSelectionChange={entry?.onSelectionChange}
        workspaceNav={entry?.workspaceNav}
        pickFolder={entry?.pickFolder}
        terminalAgentTools={entry?.terminalAgentTools}
        openInEditor={entry?.openInEditor}
        openInTerminal={entry?.openInTerminal}
        openInNewWindow={entry?.openInNewWindow}
        externalOpen={entry?.externalOpen}
        openExternalUrl={entry?.openExternalUrl}
        renderSessionChat={entry?.renderSessionChat}
        renderAgentPane={entry?.renderAgentPane}
        launchHarnessTerminal={entry?.launchHarnessTerminal}
        prepareHarnessTerminal={entry?.prepareHarnessTerminal}
        renderFirstRun={entry?.renderFirstRun}
        renderOnboarding={entry?.renderOnboarding}
        onProjectsListed={entry?.onProjectsListed}
      />
    )
  }
}
