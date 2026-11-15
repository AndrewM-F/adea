// The Dev center's optional tab strip: one tab per split layout, and a New tab menu that lists
// what a tab can open (a terminal, the default agent, or one of this machine's CLI agents).
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Bot, Files, Plus, SquareTerminal, X } from 'lucide-solid'
import { createResource, createSignal, For, Show, type JSX } from 'solid-js'

import { HarnessMark } from '../harness-mark'
import { effectiveShortcuts, shortcutRows } from '../shortcuts'
import type { LaunchableHarness } from '../terminal/harness-launch'
import type { DevTabSummary } from './tabs'

export type DevTabStripItem = Readonly<{ id: string; summary: DevTabSummary }>

export type DevTabStripProps = Readonly<{
  tabs: readonly DevTabStripItem[]
  activeId: string
  /** False at the tab limit: the New tab menu is disabled. */
  canAdd: boolean
  onSelect(id: string): void
  onClose(id: string): void
  /** Absent where this session cannot start terminals. */
  onNewTerminal?: () => void
  onNewAgent?: () => void
  listHarnesses?: () => Promise<readonly LaunchableHarness[]>
  onLaunchHarness?: (harness: LaunchableHarness) => void
}>

/** A chord as the person has it bound, in the platform's own symbols. */
function chordLabel(id: string): string {
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
  const entry = effectiveShortcuts().find((candidate) => candidate.id === id)
  const row = entry ? shortcutRows([entry], mac ? '⌘' : 'Ctrl')[0] : undefined
  if (!row) return ''
  return mac ? row.keys.map((key) => (key === 'Alt' ? '⌥' : key)).join('') : row.keys.join('+')
}

const tabName = (summary: DevTabSummary) => (summary.kind === 'editor' ? 'Editor' : 'Terminal')

function NewTabMenu(props: DevTabStripProps): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [harnesses] = createResource(
    () => (open() && props.listHarnesses ? props.listHarnesses : undefined),
    (load) => load().catch(() => [] as readonly LaunchableHarness[])
  )
  const keys = (id: string) => (open() ? chordLabel(id) : '')
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size="icon-xs"
        tooltip="New tab"
        aria-label="New tab"
        disabled={!props.canAdd}
        data-dev-new-tab=""
      >
        <Plus aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow placement="bottom-start">
        <DropdownMenuGroup>
          <DropdownMenuLabel>New tab</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={props.onNewTerminal === undefined}
            onSelect={() => props.onNewTerminal?.()}
            aria-label="New terminal tab"
            shortcut={keys('dev.new-terminal')}
          >
            <SquareTerminal aria-hidden="true" />
            Terminal
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={props.onNewAgent === undefined}
            onSelect={() => props.onNewAgent?.()}
            aria-label="New agent tab"
            shortcut={keys('dev.new-agent-terminal')}
          >
            <Bot aria-hidden="true" />
            Agent
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <Show when={props.listHarnesses}>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Launch an agent</DropdownMenuLabel>
            <Show
              when={(harnesses() ?? []).length > 0}
              fallback={
                <DropdownMenuItem disabled>
                  {harnesses.loading ? 'Finding agents…' : 'No agents found on this machine'}
                </DropdownMenuItem>
              }
            >
              <For each={harnesses()}>
                {(harness) => (
                  <DropdownMenuItem
                    disabled={props.onLaunchHarness === undefined}
                    onSelect={() => props.onLaunchHarness?.(harness)}
                    aria-label={`Launch ${harness.name} in a new tab`}
                    title={harness.command}
                  >
                    <HarnessMark harnessId={harness.id} name={harness.name} class="size-4" />
                    <span class="min-w-0 flex-1 truncate">{harness.name}</span>
                    <Text variant="code" tone="muted">
                      {harness.command}
                    </Text>
                  </DropdownMenuItem>
                )}
              </For>
            </Show>
          </DropdownMenuGroup>
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DevTabStrip(props: DevTabStripProps): JSX.Element {
  return (
    <div class="dev-tab-strip" data-dev-tab-strip="">
      <Tabs class="min-w-0 overflow-x-auto" value={props.activeId} onChange={props.onSelect}>
        <TabsList appearance="segmented" aria-label="Dev tabs">
          <For each={props.tabs}>
            {(tab, index) => (
              <>
                <TabsTrigger appearance="segmented" value={tab.id} data-dev-tab={tab.id}>
                  <Show
                    when={tab.summary.kind === 'editor'}
                    fallback={<SquareTerminal aria-hidden="true" />}
                  >
                    <Files aria-hidden="true" />
                  </Show>
                  <span>{tabName(tab.summary)}</span>
                  <Show when={tab.summary.panes > 1}>
                    <Text variant="caption" tone="muted" aria-label={`${tab.summary.panes} panes`}>
                      {tab.summary.panes}
                    </Text>
                  </Show>
                </TabsTrigger>
                <Show when={props.tabs.length > 1}>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Close tab"
                    aria-label={`Close tab ${index() + 1}`}
                    data-dev-tab-close={tab.id}
                    onClick={() => props.onClose(tab.id)}
                  >
                    <X aria-hidden="true" />
                  </ActionButton>
                </Show>
              </>
            )}
          </For>
        </TabsList>
      </Tabs>
      <NewTabMenu {...props} />
    </div>
  )
}
