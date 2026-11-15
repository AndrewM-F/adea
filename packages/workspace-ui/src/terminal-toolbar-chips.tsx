import {
  AGENT_TOOLBAR_ITEMS,
  AGENT_TOOLBAR_LABELS,
  agentToolbarSide,
  isDefaultAgentToolbar,
  placeAgentToolbarItem,
  resetAgentToolbar,
  setAgentToolbarItem,
  toolbarPreferences,
  updateToolbarPreferences,
  type AgentToolbarItem,
  type AgentToolbarSide,
} from '@adea-ai/dev-view/terminal-preferences'
import { Button } from '@adea-ai/ui/components/ui/button'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  Bot,
  CircleStop,
  FolderOpen,
  GitBranch,
  Hexagon,
  Mic,
  Paperclip,
  Settings2,
  SquarePen,
  Timer,
} from 'lucide-solid'
import { createSignal, For, Show, type Component } from 'solid-js'

type Zone = AgentToolbarSide | 'hidden'

const ZONES: readonly Zone[] = ['left', 'right', 'hidden']

const ZONE_LABELS: Readonly<Record<Zone, string>> = {
  left: 'Left',
  right: 'Right',
  hidden: 'Hidden',
}

/** What each chip says on the toolbar itself. */
const CHIP_LABELS: Readonly<Record<AgentToolbarItem, string>> = {
  agent: 'Agent',
  attach: 'Attach',
  voice: 'Voice',
  elapsed: 'Elapsed',
  'rich-input': 'Compose',
  interrupt: 'Interrupt',
  node: 'Node',
  cwd: 'Folder',
  branch: 'Branch',
  settings: 'Settings',
}

const CHIP_ICONS: Readonly<Record<AgentToolbarItem, Component<{ class?: string }>>> = {
  agent: Bot,
  attach: Paperclip,
  voice: Mic,
  elapsed: Timer,
  'rich-input': SquarePen,
  interrupt: CircleStop,
  node: Hexagon,
  cwd: FolderOpen,
  branch: GitBranch,
  settings: Settings2,
}

const DRAG_TYPE = 'application/x-adea-toolbar-chip'

function isToolbarItem(value: string): value is AgentToolbarItem {
  return (AGENT_TOOLBAR_ITEMS as readonly string[]).includes(value)
}

function refocus(item: AgentToolbarItem) {
  queueMicrotask(() =>
    document.querySelector<HTMLElement>(`[data-toolbar-chip="${item}"]`)?.focus()
  )
}

/** The place among a zone's chips that a pointer at `clientX` is over. */
export function chipDropIndex(
  chips: readonly Pick<DOMRect, 'left' | 'width'>[],
  clientX: number
): number {
  const index = chips.findIndex((chip) => clientX < chip.left + chip.width / 2)
  return index < 0 ? chips.length : index
}

/**
 * The bottom toolbar's chips as the toolbar draws them: a left group, a right group and the
 * chips left out. Drag a chip to move it within a group, across to the other side, or out.
 *
 * From the keyboard a focused chip moves with the arrow keys: Left and Right step through the
 * groups in order (past the end of one is the start of the next), Delete hides it.
 */
export function TerminalToolbarChips() {
  const preferences = toolbarPreferences
  const [dragging, setDragging] = createSignal<AgentToolbarItem | undefined>()
  const [target, setTarget] = createSignal<{ zone: Zone; index: number } | undefined>()
  const zoneElements = new Map<Zone, HTMLElement>()

  const chips = (zone: Zone): readonly AgentToolbarItem[] =>
    zone === 'hidden'
      ? AGENT_TOOLBAR_ITEMS.filter((item) => !preferences().agentToolbar.includes(item))
      : agentToolbarSide(preferences(), zone)

  const place = (item: AgentToolbarItem, zone: Zone, index: number) =>
    updateToolbarPreferences((saved) =>
      zone === 'hidden'
        ? setAgentToolbarItem(saved, item, false)
        : placeAgentToolbarItem(saved, item, zone, index)
    )

  const indexAt = (zone: Zone, clientX: number, moving: AgentToolbarItem | undefined) => {
    const element = zoneElements.get(zone)
    if (!element) return 0
    const rects = [...element.querySelectorAll<HTMLElement>('[data-toolbar-chip]')]
      .filter((chip) => chip.dataset['toolbarChip'] !== moving)
      .map((chip) => chip.getBoundingClientRect())
    return chipDropIndex(rects, clientX)
  }

  const step = (item: AgentToolbarItem, direction: -1 | 1) => {
    const zone = ZONES.find((candidate) => chips(candidate).includes(item)) ?? 'hidden'
    const at = chips(zone).indexOf(item)
    const next = at + direction
    if (next >= 0 && next < chips(zone).length) {
      if (zone !== 'hidden') place(item, zone, next)
      return
    }
    const neighbour = ZONES[ZONES.indexOf(zone) + direction]
    if (!neighbour) return
    place(item, neighbour, direction === 1 ? 0 : chips(neighbour).length)
  }

  return (
    <div class="flex w-full min-w-0 flex-col gap-2" data-terminal-toolbar-chips>
      <For each={ZONES}>
        {(zone) => (
          <div class="flex min-w-0 items-center gap-2">
            <span class="w-12 shrink-0 text-xs text-muted-foreground">{ZONE_LABELS[zone]}</span>
            <ul
              ref={(element) => zoneElements.set(zone, element)}
              aria-label={`Bottom toolbar, ${ZONE_LABELS[zone].toLowerCase()}`}
              data-toolbar-zone={zone}
              data-drop-active={target()?.zone === zone ? '' : undefined}
              class={cn(
                'flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-1 rounded-lg border border-dashed border-border p-1 data-drop-active:border-primary data-drop-active:bg-surface-hover',
                { 'justify-end': zone === 'right' }
              )}
              onDragOver={(event) => {
                if (!event.dataTransfer?.types.includes(DRAG_TYPE)) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                const index = indexAt(zone, event.clientX, dragging())
                const current = target()
                if (current?.zone !== zone || current.index !== index) setTarget({ zone, index })
              }}
              onDragLeave={(event) => {
                if (
                  event.relatedTarget instanceof Node &&
                  event.currentTarget.contains(event.relatedTarget)
                )
                  return
                if (target()?.zone === zone) setTarget(undefined)
              }}
              onDrop={(event) => {
                const item = event.dataTransfer?.getData(DRAG_TYPE) ?? ''
                setTarget(undefined)
                setDragging(undefined)
                if (!isToolbarItem(item)) return
                event.preventDefault()
                place(item, zone, indexAt(zone, event.clientX, item))
              }}
            >
              <For each={chips(zone)}>
                {(item, index) => {
                  const Icon = CHIP_ICONS[item]
                  return (
                    <li
                      class={cn(
                        'relative flex flex-none items-center overflow-hidden rounded-full border border-border bg-background focus-within:ring-2 focus-within:ring-ring',
                        {
                          'opacity-40': dragging() === item,
                          'border-dashed': zone === 'hidden',
                          'ms-2 overflow-visible before:absolute before:-start-2 before:h-5 before:w-0.5 before:rounded-full before:bg-primary':
                            target()?.zone === zone &&
                            dragging() !== item &&
                            target()?.index ===
                              chips(zone)
                                .filter((chip) => chip !== dragging())
                                .indexOf(item),
                        }
                      )}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        draggable={true}
                        data-toolbar-chip={item}
                        data-chip-index={index()}
                        title={AGENT_TOOLBAR_LABELS[item]}
                        aria-label={`${AGENT_TOOLBAR_LABELS[item]}, ${ZONE_LABELS[zone].toLowerCase()}. Drag, or use the arrow keys, to move.`}
                        class="cursor-grab select-none active:cursor-grabbing"
                        onDragStart={(event) => {
                          event.dataTransfer?.setData(DRAG_TYPE, item)
                          event.dataTransfer?.setData('text/plain', CHIP_LABELS[item])
                          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                          setDragging(item)
                        }}
                        onDragEnd={() => {
                          setDragging(undefined)
                          setTarget(undefined)
                        }}
                        onKeyDown={(event) => {
                          if (event.altKey || event.metaKey || event.ctrlKey) return
                          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                            event.preventDefault()
                            step(item, event.key === 'ArrowLeft' ? -1 : 1)
                            refocus(item)
                          } else if (
                            (event.key === 'Delete' || event.key === 'Backspace') &&
                            zone !== 'hidden'
                          ) {
                            event.preventDefault()
                            place(item, 'hidden', 0)
                            refocus(item)
                          }
                        }}
                      >
                        <Icon aria-hidden="true" />
                        {CHIP_LABELS[item]}
                      </Button>
                    </li>
                  )
                }}
              </For>
            </ul>
          </div>
        )}
      </For>
      <Show when={!isDefaultAgentToolbar(preferences())}>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          class="self-end"
          onClick={() => updateToolbarPreferences(resetAgentToolbar)}
        >
          Restore default
        </Button>
      </Show>
    </div>
  )
}
