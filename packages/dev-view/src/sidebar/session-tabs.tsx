// The horizontal layout's session tabs: the selected project's sessions over the panes, each with
// its status and a close button that archives it, and New session at the end. Each session keeps
// its own split panes.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import type { LeafStatus } from '@adea-ai/workspace-nav/model'
import { LeafStatusIcon } from '@adea-ai/workspace-nav/nav-icons'
import { Plus, X } from '@lucide/solid'
import { For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

export type DevSessionTab = Readonly<{
  /** The sidebar leaf the tab stands for. */
  id: string
  label: string
  status: LeafStatus
}>

export type DevSessionTabsProps = Readonly<{
  /** The selected project; absent before one is picked. */
  projectName?: string
  tabs: readonly DevSessionTab[]
  /** The selected session's tab, when it is one of these. */
  activeId: string | undefined
  onSelect(id: string): void
  /** Archives the session; it moves to Settings › Archived sessions. */
  onClose(id: string): void
  /** Absent while no session can start (no runtime, or the project has no repository). */
  onNew?: () => void
}>

/** The placeholder tab's value: no session is open, the center shows its picker. */
export const DEV_SESSION_PLACEHOLDER_TAB = 'dev-session-placeholder'

export function DevSessionTabs(props: DevSessionTabsProps): JSX.Element {
  // With no session open the strip still shows a tab: the center's placeholder (pick a project or
  // start a terminal), first and selected, so the layout never reads as empty.
  const placeholder = () =>
    props.activeId === undefined || !props.tabs.some((tab) => tab.id === props.activeId)
  const placeholderLabel = () => (props.projectName ? 'New session' : 'Select a project')
  return (
    <div class="dev-session-tabs" data-dev-session-tabs="">
      <Tabs
        value={placeholder() ? DEV_SESSION_PLACEHOLDER_TAB : props.activeId}
        onChange={(value) => {
          if (value !== DEV_SESSION_PLACEHOLDER_TAB) props.onSelect(value)
        }}
      >
        <TabsList
          appearance="segmented"
          aria-label={props.projectName ? `${props.projectName} sessions` : 'Sessions'}
        >
          <Show when={placeholder()}>
            <TabsTrigger
              appearance="segmented"
              value={DEV_SESSION_PLACEHOLDER_TAB}
              data-dev-session-tab-placeholder=""
            >
              <span>{placeholderLabel()}</span>
            </TabsTrigger>
          </Show>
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
      <Show when={props.onNew}>
        {(onNew) => (
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            tooltip="New session"
            aria-label={props.projectName ? `New session in ${props.projectName}` : 'New session'}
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
