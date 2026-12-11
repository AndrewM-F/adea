import './harness.css'
import type { WorkspaceSummary } from '@adea-ai/types'
import { createSignal, onSettled } from 'solid-js'
import { render } from '@solidjs/web'
import { ApplicationShell } from '@adea-ai/app-framework/app-shell'
import { WorkspaceLogo } from '@adea-ai/app-ui/components/workspace-logo'
import {
  globalWorkspaceRailSlots,
  RailHomeMark,
} from '../../../../packages/workspace-ui/src/global-workspace-rail'
import type { WorkspaceAppId } from '../../../../packages/workspace-ui/src/workspace-apps'
import { Button } from '@adea-ai/ui/components/ui/button'
import { registerBuiltInApps } from '@adea-ai/apps/registry'

// The shell registers the built-in apps; the harness lists them the same way.
registerBuiltInApps()

const timestamp = '2026-09-27T00:00:00.000Z'
const work: WorkspaceSummary = {
  id: 'workspace-work',
  name: 'Work',
  scene: 'work',
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: timestamp,
}

/**
 * A chat surface's own Cmd/Ctrl+K, as a bubbling window listener that defers to anything that
 * already handled the chord. It mounts after the shell, as a real chat view does; the shell's
 * search listener (also bubbling since app-framework #292) is registered first and wins.
 */
function StandaloneChatShortcut(props: { active: () => boolean; onSearch: () => void }) {
  const listener = (event: KeyboardEvent) => {
    if (
      !event.defaultPrevented &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'k' &&
      props.active()
    ) {
      event.preventDefault()
      props.onSearch()
    }
  }
  // onSettled takes its cleanup as a return value; onCleanup is not allowed inside it.
  onSettled(() => {
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  })
  return null
}

function Harness() {
  const [view, setView] = createSignal<WorkspaceAppId>('virtual')
  const [libraryActive, setLibraryActive] = createSignal(false)
  const [searchRequests, setSearchRequests] = createSignal(0)
  const [chatSearchRequests, setChatSearchRequests] = createSignal(0)
  const [homeRequests, setHomeRequests] = createSignal(0)

  const setMode = (nextView: WorkspaceAppId, inLibrary = false) => {
    setView(nextView)
    setLibraryActive(inLibrary)
  }
  const rail = globalWorkspaceRailSlots({
    accountMenu: null,
    activeWorkspace: work,
    views: ['virtual', 'agent', 'dev'],
    onOpenPlugins: () => {},
    onOpenAppLibrary: () => setMode('agent', true),
    get libraryActive() {
      return libraryActive()
    },
    onViewChange: (next) => setMode(next),
    get view() {
      return view()
    },
  })

  return (
    <>
      <Button onClick={() => setMode('virtual')}>Use Virtual view</Button>
      <Button onClick={() => setMode('agent')}>Use Agent view</Button>
      <Button onClick={() => setMode('dev')}>Use Dev view</Button>
      <Button onClick={() => setMode('agent', true)}>Use App Library</Button>
      <ApplicationShell
        name="ADEA"
        mark={
          <RailHomeMark onOpenHome={() => setHomeRequests((count) => count + 1)}>
            <WorkspaceLogo aria-hidden="true" class="size-9" />
          </RailHomeMark>
        }
        destinations={[]}
        activeDestination={view()}
        onNavigate={() => {}}
        rail={rail.rail}
        footer={rail.footer}
        onSearch={() => setSearchRequests((count) => count + 1)}
        searchLabel="Search workspace"
        title="Harness"
        content={null}
      />
      {/* Mounted after the shell, as a chat surface is: the shell's search listener comes first. */}
      <StandaloneChatShortcut
        active={() => view() === 'agent' && !libraryActive()}
        onSearch={() => setChatSearchRequests((count) => count + 1)}
      />
      <output aria-label="Global search requests">{searchRequests()}</output>
      <output aria-label="Chat search requests">{chatSearchRequests()}</output>
      <output aria-label="Home requests">{homeRequests()}</output>
    </>
  )
}

render(() => <Harness />, document.querySelector('#harness-root')!)
