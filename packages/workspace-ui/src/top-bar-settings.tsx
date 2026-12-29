import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Bell, CircleHelp, Gauge, Palette, Plus, Search, Settings, X } from '@lucide/solid'
import { createSignal, For, Show, type Component } from 'solid-js'

import { focusAfterChange } from './settings-focus'
import { chipDropIndex } from './terminal-toolbar-chips'
import {
  hiddenTopBarActions,
  isDefaultTopBarPreferences,
  isTopBarAction,
  placeTopBarAction,
  resetTopBarPreferences,
  setTopBarNavigationVisible,
  stepTopBarAction,
  TOP_BAR_ACTION_LABELS,
  topBarPreferences,
  updateTopBarPreferences,
  type TopBarActionId,
} from './top-bar-preferences'

type Zone = 'shown' | 'hidden'

const ZONES: readonly Zone[] = ['shown', 'hidden']

const ZONE_LABELS: Readonly<Record<Zone, string>> = {
  shown: 'Shown in top bar',
  hidden: 'Hidden',
}

const ACTION_ICONS: Readonly<Record<TopBarActionId, Component<{ class?: string }>>> = {
  resources: Gauge,
  appearance: Palette,
  notifications: Bell,
  search: Search,
  settings: Settings,
  help: CircleHelp,
}

const DRAG_TYPE = 'application/x-adea-top-bar-action'

function refocus(item: TopBarActionId) {
  queueMicrotask(() =>
    document.querySelector<HTMLElement>(`[data-top-bar-chip="${item}"]`)?.focus()
  )
}

export function topBarChipName(
  item: TopBarActionId,
  zone: Zone,
  index: number,
  count: number
): string {
  const label = TOP_BAR_ACTION_LABELS[item]
  if (zone === 'hidden') {
    return `${label}, hidden. Activate or drag to add to the top bar.`
  }
  return `${label}, ${index + 1} of ${count} in top bar. Drag, or use the arrow keys, to move.`
}

/**
 * Settings › Appearance › Top bar: add, remove, and reorder the top bar's action buttons, and
 * toggle Back/Forward navigation arrows. Changes apply immediately and persist per device.
 */
export function TopBarSettings() {
  const preferences = topBarPreferences
  const [dragging, setDragging] = createSignal<TopBarActionId | undefined>()
  const [target, setTarget] = createSignal<{ zone: Zone; index: number } | undefined>()
  const [announcement, setAnnouncement] = createSignal('')
  const zoneElements = new Map<Zone, HTMLElement>()

  const itemsIn = (zone: Zone): readonly TopBarActionId[] =>
    zone === 'shown' ? preferences().actions : hiddenTopBarActions(preferences())

  const indexAt = (zone: Zone, event: DragEvent, dragged?: TopBarActionId): number => {
    const list = zoneElements.get(zone)
    if (!list) return itemsIn(zone).length
    const rects = [...list.querySelectorAll<HTMLElement>('[data-top-bar-chip]')]
      .filter((element) => element.dataset.topBarChip !== dragged)
      .map((element) => element.getBoundingClientRect())
    return chipDropIndex(rects, event.clientX, event.clientY)
  }

  const place = (item: TopBarActionId, zone: Zone, index?: number) => {
    const label = TOP_BAR_ACTION_LABELS[item]
    const next = updateTopBarPreferences((previous) =>
      placeTopBarAction(previous, item, zone === 'shown', index)
    )
    if (zone === 'hidden') {
      setAnnouncement(`${label} removed from the top bar.`)
    } else {
      const position = next.actions.indexOf(item) + 1
      setAnnouncement(`${label} placed at position ${position} of ${next.actions.length}.`)
    }
  }

  const step = (item: TopBarActionId, delta: -1 | 1) => {
    const label = TOP_BAR_ACTION_LABELS[item]
    const previous = preferences()
    const next = updateTopBarPreferences((current) => stepTopBarAction(current, item, delta))
    if (next === previous) return
    const position = next.actions.indexOf(item)
    if (position === -1) {
      setAnnouncement(`${label} removed from the top bar.`)
    } else {
      setAnnouncement(`${label} moved to position ${position + 1} of ${next.actions.length}.`)
    }
  }

  return (
    <div class="flex flex-col gap-6" data-slot="top-bar-settings">
      <SettingsSection
        title="Action buttons"
        description="Drag buttons to reorder them, click to add or remove, or use the arrow keys on a focused button."
        bodyLayout="content"
      >
        <div class="flex flex-col gap-3">
          <For each={ZONES}>
            {(zone) => {
              const items = () => itemsIn(zone)
              return (
                <div class="flex flex-col gap-1.5">
                  <Text as="span" variant="label" tone="muted">
                    {ZONE_LABELS[zone]}
                  </Text>
                  <ul
                    ref={(element) => zoneElements.set(zone, element)}
                    aria-label={ZONE_LABELS[zone]}
                    data-top-bar-zone={zone}
                    class={cn(
                      'flex min-h-10 flex-wrap items-center gap-1.5 rounded-md border border-dashed border-border bg-muted/40 px-2 py-1.5',
                      {
                        'border-primary': target()?.zone === zone,
                      }
                    )}
                    onDragOver={(event) => {
                      if (!event.dataTransfer?.types.includes(DRAG_TYPE)) return
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'move'
                      const index = indexAt(zone, event, dragging())
                      const current = target()
                      if (current?.zone !== zone || current.index !== index)
                        setTarget({ zone, index })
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
                      if (!isTopBarAction(item)) return
                      event.preventDefault()
                      place(item, zone, indexAt(zone, event, item))
                    }}
                  >
                    <Show
                      when={items().length > 0}
                      fallback={
                        <li class="px-1 text-xs text-muted-foreground">
                          {zone === 'shown'
                            ? 'No action buttons shown. Add one from below.'
                            : 'Every action button is in the top bar.'}
                        </li>
                      }
                    >
                      <For each={items()}>
                        {(item, index) => {
                          const Icon = ACTION_ICONS[item]
                          const label = TOP_BAR_ACTION_LABELS[item]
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
                                      items()
                                        .filter((candidate) => candidate !== dragging())
                                        .indexOf(item),
                                }
                              )}
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                draggable="true"
                                data-top-bar-chip={item}
                                data-chip-index={index()}
                                title={label}
                                aria-label={topBarChipName(item, zone, index(), items().length)}
                                class="cursor-grab select-none active:cursor-grabbing"
                                onClick={() => {
                                  if (zone === 'hidden') {
                                    place(item, 'shown')
                                    refocus(item)
                                  }
                                }}
                                onDragStart={(event) => {
                                  event.dataTransfer?.setData(DRAG_TYPE, item)
                                  event.dataTransfer?.setData('text/plain', label)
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
                                    zone === 'shown'
                                  ) {
                                    event.preventDefault()
                                    place(item, 'hidden')
                                    refocus(item)
                                  }
                                }}
                              >
                                <Show when={zone === 'hidden'}>
                                  <Plus aria-hidden="true" />
                                </Show>
                                <Icon aria-hidden="true" />
                                {label}
                              </Button>
                              <Show when={zone === 'shown'}>
                                <ActionButton
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  tooltip={`Remove ${label}`}
                                  aria-label={`Remove ${label} from top bar`}
                                  onClick={() => {
                                    place(item, 'hidden')
                                    refocus(item)
                                  }}
                                >
                                  <X aria-hidden="true" />
                                </ActionButton>
                              </Show>
                            </li>
                          )
                        }}
                      </For>
                    </Show>
                  </ul>
                </div>
              )
            }}
          </For>
          <Show when={!isDefaultTopBarPreferences(preferences())}>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              class="self-end"
              onClick={() => {
                updateTopBarPreferences(resetTopBarPreferences)
                setAnnouncement('Top bar restored to defaults.')
                focusAfterChange(() =>
                  zoneElements.get('shown')?.querySelector<HTMLElement>('[data-top-bar-chip]')
                )
              }}
            >
              Restore default
            </Button>
          </Show>
        </div>
      </SettingsSection>
      <SettingsSection title="Navigation">
        <SettingsRow
          label="Back and forward"
          help="Show history arrows on the left of the top bar."
        >
          <Switch
            checked={preferences().showNavigation}
            onChange={(showNavigation) =>
              updateTopBarPreferences((previous) =>
                setTopBarNavigationVisible(previous, showNavigation)
              )
            }
            aria-label="Back and forward"
            children={false}
          />
        </SettingsRow>
      </SettingsSection>
      <span class="sr-only" role="status">
        {announcement()}
      </span>
    </div>
  )
}
