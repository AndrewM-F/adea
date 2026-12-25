/*
 * Devices pane: responsive emulation plus capability-gated iOS/Android
 * sessions. Inventory grouping, capability guidance strings, and explicit
 * start/stop semantics follow Orca's emulator availability surface (MIT,
 * revision 403b62a8d8fa6e896a93acc4c15405be0f0b7dc7) translated to Solid;
 * the responsive lane is always available (Dev Runtime spec).
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type {
  DeviceCapabilityReport,
  DeviceInventoryItem,
  DeviceSession,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import { MonitorSmartphone, Play, Smartphone, Square } from '@lucide/solid'
import { For, Show, createSignal, onCleanup } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import { createShownResource } from '../shown-resource'
import {
  findResponsiveInventoryItem,
  groupDeviceInventory,
  runningResponsiveSession,
} from './device-model'
import '../browser/browser-pane.css'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ListRowControl } from '@adea-ai/ui/components/composites/list-row'
import { Text } from '@adea-ai/ui/components/ui/typography'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  hasDevUtilitySession,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'

export type DeviceInventoryPage = { items: readonly DeviceInventoryItem[] }
export type DeviceSessionsPage = { items: readonly DeviceSession[] }

export function DevicesPane(props: { context: DevUtilityContextReader }) {
  const [error, setError] = createSignal<string | undefined>(undefined)
  const context = () => props.context()
  const runtime = () => context().runtime
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())

  const contextKey = () => {
    const current = context()
    return current.runtime.state().status === 'ready' && current.scope
      ? devUtilityContextKey(current)
      : undefined
  }
  const sessionKey = () => (hasDevUtilitySession(context()) ? contextKey() : undefined)

  const serviceReady = () => runtime().state().status === 'ready'
  createNoticeToast(() => (context().scope && serviceReady() ? error() : undefined), {
    key: 'devices-error',
  })
  const [inventory] = createShownResource(contextKey, async (key) => {
    const fence = fences.capture('scope')
    if (!key || !fence || devUtilityContextKey(fence.context) !== key) return { items: [] }
    const page = await readDevUtilityCommand<DeviceInventoryPage>(fence, 'dev.device.list', {})
    return { contextKey: key, items: page?.items ?? [] }
  })
  const [sessions, { refetch: refetchSessions }] = createShownResource(sessionKey, async (key) => {
    const fence = fences.capture('session')
    if (!key || !fence || devUtilityContextKey(fence.context) !== key) return { items: [] }
    const page = await readDevUtilityCommand<DeviceSessionsPage>(fence, 'dev.device.sessions', {
      runtimeSessionId: fence.context.runtimeSessionId!,
    })
    return {
      contextKey: key,
      items: (page?.items ?? []).filter(
        (session) =>
          session.runtimeSessionId === fence.context.runtimeSessionId &&
          sameScope(session.scope, fence.context.scope)
      ),
    }
  })
  const [capabilities] = createShownResource(contextKey, async (key) => {
    const fence = fences.capture('scope')
    if (!key || !fence || devUtilityContextKey(fence.context) !== key) return undefined
    const report = await readDevUtilityCommand<DeviceCapabilityReport>(
      fence,
      'dev.device.capabilities',
      {}
    )
    return { contextKey: key, report }
  })

  const platformAvailability = () => {
    if (capabilities.state !== 'ready' && capabilities.state !== 'refreshing') return undefined
    if (capabilities()?.contextKey !== contextKey()) return undefined
    const rows = capabilities()?.report?.items
    const ios = rows?.find((item) => item.platform === 'ios')
    const android = rows?.find((item) => item.platform === 'android')
    return ios && android
      ? { ios: ios.state === 'available', android: android.state === 'available' }
      : undefined
  }

  const inventoryItems = () =>
    inventory.state === 'ready' || inventory.state === 'refreshing'
      ? inventory()?.contextKey === contextKey()
        ? (inventory()?.items ?? [])
        : []
      : []

  const sessionItems = () =>
    (sessions()?.contextKey === contextKey() ? sessions()?.items : undefined) ?? []

  type Fence = NonNullable<ReturnType<typeof fences.capture>>

  function runDeviceCommand(
    fence: Fence,
    operation: 'dev.device.start' | 'dev.device.stop',
    body: Record<string, unknown>,
    resource: { kind: string; id: string; generation: number },
    failure: string
  ): void {
    executeDevUtilityCommand<DeviceSession>(fence, operation, body, resource)
      .then(() => {
        if (!fence.isCurrent()) return
        setError(undefined)
        void refetchSessions()
      })
      .catch((reply) => {
        if (fence.isCurrent() && !isDevUtilityContextChanged(reply))
          setError(`${reply.error?.code ?? 'error'}: ${reply.error?.message ?? failure}`)
      })
  }

  function startInventoryItem(fence: Fence, item: DeviceInventoryItem): void {
    runDeviceCommand(
      fence,
      'dev.device.start',
      {
        inventoryId: item.id,
        expectedGeneration: item.generation,
        runtimeSessionId: fence.context.runtimeSessionId!,
      },
      { kind: 'device_inventory', id: item.id, generation: item.generation },
      'start failed'
    )
  }

  function startDevice(item: DeviceInventoryItem): void {
    const fence = fences.capture('session')
    if (
      !fence ||
      !inventoryItems().some(
        (current) => current.id === item.id && current.generation === item.generation
      )
    ) {
      setError('no active runtime session')
      return
    }
    // `dev.device.start` binds a `device_inventory` resource, so the command
    // MUST carry it — `buildDevCommand` throws without one, which made every
    // inventory-row start fail locally before any request was sent.
    startInventoryItem(fence, item)
  }

  function startResponsive(): void {
    const fence = fences.capture('session')
    if (!fence) {
      setError('no active runtime session')
      return
    }
    // The responsive row is an inventory entry like any other: it needs the
    // same resource binding and generation, not a hardcoded id and no binding.
    const responsive = findResponsiveInventoryItem(inventoryItems())
    if (!responsive) {
      setError('the responsive device inventory entry is not available')
      return
    }
    startInventoryItem(fence, responsive)
  }

  function stopDevice(session: DeviceSession): void {
    const fence = fences.capture('session')
    if (
      !fence ||
      session.runtimeSessionId !== fence.context.runtimeSessionId ||
      !sameScope(session.scope, fence.context.scope)
    )
      return
    runDeviceCommand(
      fence,
      'dev.device.stop',
      {
        deviceSessionId: session.id,
        expectedGeneration: session.generation,
        confirmationId: `stop-${session.inventoryId}`,
      },
      { kind: 'device_session', id: session.id, generation: session.generation },
      'stop failed'
    )
  }

  const responsiveSession = () =>
    runningResponsiveSession(
      sessionItems().filter(
        (entry) =>
          entry.runtimeSessionId === context().runtimeSessionId &&
          sameScope(entry.scope, context().scope)
      )
    )

  return (
    <section class="dev-browser" aria-label="Devices">
      <div class="dev-browser__identity" role="status">
        <MonitorSmartphone aria-hidden="true" />
        <strong>Device mode</strong>
        <span>responsive always available · simulators capability-gated</span>
      </div>
      <Show
        when={context().scope}
        fallback={
          <p class="dev-empty-state" role="status">
            Devices need a running session.
          </p>
        }
      >
        <Show
          when={serviceReady()}
          fallback={<p class="dev-empty-state">Device sessions are unavailable.</p>}
        >
          <div class="dev-devices__list">
            <Text variant="overline" class="mt-1.5 mx-2 block">
              Responsive
            </Text>
            <div class="dev-browser__actions">
              <p
                role="status"
                class={!hasDevUtilitySession(context()) ? 'dev-terminal-muted' : 'sr-only'}
              >
                <Show when={!hasDevUtilitySession(context())}>
                  Start and stop need a running session.
                </Show>
              </p>
              <Show
                when={responsiveSession()}
                fallback={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!hasDevUtilitySession(context())}
                    onClick={startResponsive}
                  >
                    <Play aria-hidden="true" />
                    Start responsive session
                  </Button>
                }
              >
                {(session) => (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => stopDevice(session())}
                  >
                    <Square aria-hidden="true" />
                    Stop responsive session ({session().state})
                  </Button>
                )}
              </Show>
            </div>
            <p class="dev-terminal-muted">Set viewport size in the Browser pane.</p>
            <Show
              when={platformAvailability()}
              fallback={
                <Show
                  when={capabilities.state === 'errored'}
                  fallback={<LoadingSkeleton label="Checking simulator toolchains" count={2} />}
                >
                  <p class="dev-terminal-muted">
                    Simulator toolchain availability could not be checked.
                  </p>
                </Show>
              }
            >
              {(availability) => (
                <Show
                  when={inventory.state === 'ready' || inventory.state === 'refreshing'}
                  fallback={
                    <Show
                      when={inventory.state === 'errored'}
                      fallback={<LoadingSkeleton label="Loading device inventory" count={3} />}
                    >
                      <p class="dev-terminal-muted">Device inventory could not be loaded.</p>
                    </Show>
                  }
                >
                  <For
                    each={groupDeviceInventory(inventoryItems(), availability()).filter(
                      (group) => group.platform !== 'responsive'
                    )}
                  >
                    {(group) => (
                      <>
                        <Text variant="overline" class="mt-1.5 mx-2 block">
                          {group.label}
                        </Text>
                        <Show when={group.guidance}>
                          {(guidance) => <p class="dev-terminal-muted">{guidance()}</p>}
                        </Show>
                        <Show when={!group.guidance && group.items.length === 0}>
                          <p class="dev-terminal-muted">No devices found.</p>
                        </Show>
                        <For each={group.items}>
                          {(item) => {
                            const attached = () =>
                              sessionItems().some(
                                (session) =>
                                  session.inventoryId === item.id && session.state === 'attached'
                              )
                            return (
                              <ListRowControl
                                as="div"
                                stackTrailing={false}
                                description={`${item.platform} · ${item.state}`}
                                leading={<Smartphone aria-hidden="true" />}
                                trailing={
                                  <Show
                                    when={attached()}
                                    fallback={
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={
                                          item.state === 'unauthorized' ||
                                          !hasDevUtilitySession(context())
                                        }
                                        onClick={() => startDevice(item)}
                                      >
                                        <Play aria-hidden="true" />
                                        Start
                                      </Button>
                                    }
                                  >
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      onClick={() => {
                                        const session = sessionItems().find(
                                          (entry) =>
                                            entry.inventoryId === item.id &&
                                            entry.state === 'attached'
                                        )
                                        if (session) stopDevice(session)
                                      }}
                                    >
                                      <Square aria-hidden="true" />
                                      Stop
                                    </Button>
                                  </Show>
                                }
                              >
                                <span title={item.name}>{item.name}</span>
                              </ListRowControl>
                            )
                          }}
                        </For>
                      </>
                    )}
                  </For>
                </Show>
              )}
            </Show>
          </div>
        </Show>
      </Show>
    </section>
  )
}
