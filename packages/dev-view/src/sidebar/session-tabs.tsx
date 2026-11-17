// The horizontal layout's session tabs: the selected project's sessions over the panes, each with
// its status and a close button that archives it, and New session at the end. Each session keeps
// its own split panes.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Text } from '@adea-ai/ui/components/ui/typography'
import type { LeafStatus } from '@adea-ai/workspace-nav/model'
import { LeafStatusIcon } from '@adea-ai/workspace-nav/nav-icons'
import { Plus, X } from 'lucide-solid'
import { For, Show, type JSX } from 'solid-js'

export type DevSessionTab = Readonly<{
  /** The sidebar leaf the tab stands for. */
  id: string
  label: string
  status: LeafStatus
}>

export type DevSessionTabsProps = Readonly<{
  projectName: string
  tabs: readonly DevSessionTab[]
  /** The selected session's tab, when it is one of these. */
  activeId: string | undefined
  onSelect(id: string): void
  /** Archives the session; it moves to Settings › Archived sessions. */
  onClose(id: string): void
  /** Absent while no session can start (no runtime, or the project has no repository). */
  onNew?: () => void
}>

export function DevSessionTabs(props: DevSessionTabsProps): JSX.Element {
  return (
    <div class="dev-session-tabs" data-dev-session-tabs="">
      <Show
        when={props.tabs.length > 0}
        fallback={
          <span class="px-2">
            <Text variant="caption" tone="muted">
              No sessions
            </Text>
          </span>
        }
      >
        <Tabs value={props.activeId ?? ''} onChange={props.onSelect}>
          <TabsList appearance="segmented" aria-label={`${props.projectName} sessions`}>
            <For each={props.tabs}>
              {(tab) => (
                <>
                  <TabsTrigger appearance="segmented" value={tab.id} data-dev-session-tab={tab.id}>
                    <LeafStatusIcon status={tab.status} class="size-3.5" />
                    <span>{tab.label}</span>
                  </TabsTrigger>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Archive session"
                    aria-label={`Archive ${tab.label}`}
                    data-dev-session-tab-close={tab.id}
                    onClick={() => props.onClose(tab.id)}
                  >
                    <X aria-hidden="true" />
                  </ActionButton>
                </>
              )}
            </For>
          </TabsList>
        </Tabs>
      </Show>
      <Show when={props.onNew}>
        {(onNew) => (
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            tooltip="New session"
            aria-label={`New session in ${props.projectName}`}
            data-dev-session-tab-new=""
            onClick={() => onNew()()}
          >
            <Plus aria-hidden="true" />
          </ActionButton>
        )}
      </Show>
    </div>
  )
}
