/*
 * The Design app: canvases and design files from Claude Design, Figma, Canva or any https page,
 * opened in the built-in browser (its own lanes, so the Dev browser keeps its pages), and the
 * design tools' MCP servers that every agent Adea launches can use. A canvas is only a link here:
 * signing in happens in the page itself, and each harness signs in to an MCP server on its own.
 */
import type { DesignCanvas, DesignConnection, DesignState } from '@adea-ai/types/dev-runtime'
import { emptyDesignState } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { ExternalLink, Palette, Plus, X } from '@lucide/solid'
import { For, Show, createMemo, createSignal } from 'solid-js'

import { BrowserPane, type BrowserOpenRequest } from '../browser/browser-pane'
import type { DevRuntimeService } from '../platform'
import { createShownResource } from '../shown-resource'
import type { DevUtilityContext } from '../utility-context'
import { createDesignClient, type DesignClient } from './client'
import {
  addCanvas,
  addServer,
  canvasGroups,
  customConnections,
  mintCanvasId,
  officialConnection,
  officialServerProviders,
  opensInBrowser,
  providerName,
  removeCanvas,
  removeServer,
  setConnectionAgents,
} from './model'
import './design-app.css'

export type DesignAppProps = Readonly<{
  runtime: DevRuntimeService
  /**
   * Opens a canvas in the system browser. The built-in browser is headless Chromium on Linux and
   * Windows, which some sites (claude.ai's Cloudflare check) refuse.
   */
  openExternal?: (url: string) => void
  /** Test seam; production mints ids from the clock. */
  mintId?: () => string
}>

/** The project id the Design view's browser lanes are filed under. */
export const DESIGN_BROWSER_PROJECT_ID = 'adea:design'

export function DesignApp(props: DesignAppProps) {
  const scope = () => props.runtime.preferenceScope?.()
  const ready = () => props.runtime.state().status === 'ready' && scope() !== undefined
  return (
    <Show
      when={ready()}
      fallback={
        <main class="dev-design dev-design--center" aria-busy="true" aria-label="Design">
          <Spinner />
        </main>
      }
    >
      <DesignAppReady {...props} client={createDesignClient(props.runtime, scope)} />
    </Show>
  )
}

function DesignAppReady(props: DesignAppProps & { client: DesignClient }) {
  const scope = () => props.runtime.preferenceScope?.()
  const [saved, { mutate, refetch }] = createShownResource(() => props.client.state())
  const state = (): DesignState => saved() ?? emptyDesignState
  const [error, setError] = createSignal<string>()
  const [selectedId, setSelectedId] = createSignal<string>()
  const [openRequest, setOpenRequest] = createSignal<BrowserOpenRequest>()
  const [addOpen, setAddOpen] = createSignal(false)
  const [serverOpen, setServerOpen] = createSignal(false)
  let seq = 0

  const selected = createMemo(() => state().canvases.find((canvas) => canvas.id === selectedId()))

  async function save(next: DesignState): Promise<boolean> {
    const previous = state()
    mutate(next)
    try {
      mutate(await props.client.save(next))
      setError(undefined)
      return true
    } catch (failure) {
      mutate(previous)
      setError(failure instanceof Error ? failure.message : 'Design could not save.')
      return false
    }
  }

  /** The canvas shown outside Adea: it opens in the system browser, never the built-in one. */
  const external = (canvas: DesignCanvas | undefined) =>
    canvas !== undefined && props.openExternal !== undefined && opensInBrowser(canvas)

  function open(canvas: DesignCanvas): void {
    setSelectedId(canvas.id)
    if (external(canvas)) props.openExternal?.(canvas.url)
    else setOpenRequest({ url: canvas.url, seq: ++seq })
  }

  async function remove(canvas: DesignCanvas): Promise<void> {
    if (await save(removeCanvas(state(), canvas.id)))
      if (selectedId() === canvas.id) setSelectedId(undefined)
  }

  // The browser lanes belong to the Design view, not to a session or to the Dev browser.
  const browserContext = createMemo((): DevUtilityContext => {
    const active = scope()
    return {
      view: 'workspace',
      runtime: props.runtime,
      ...(active
        ? {
            scope: active,
            projectId: DESIGN_BROWSER_PROJECT_ID,
            runtimeSessionId: `design:${active.workspaceId}`.slice(0, 256),
            sessionGeneration: 1,
          }
        : {}),
      revision: 0,
    }
  })

  return (
    <main class="dev-design" aria-label="Design">
      <aside class="dev-design__list" aria-label="Canvases">
        <header class="dev-design__header">
          <h1 class="dev-design__title">Design</h1>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            aria-label="Add canvas"
            tooltip="Add canvas"
            onClick={() => setAddOpen(true)}
          >
            <Plus aria-hidden="true" />
          </ActionButton>
        </header>
        <Show when={error()}>
          {(message) => (
            <p class="dev-design__error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <nav class="dev-design__groups" aria-label="Canvases">
          <For each={canvasGroups(state())}>
            {(group) => (
              <section class="dev-design__group">
                <h2 class="dev-design__group-title">{providerName(group.provider)}</h2>
                <ul class="dev-design__rows">
                  <For each={group.canvases}>
                    {(canvas) => (
                      <li class="dev-design__row">
                        <Button
                          variant={selectedId() === canvas.id ? 'secondary' : 'ghost'}
                          size="sm"
                          class="min-w-0 flex-1 justify-start"
                          aria-current={selectedId() === canvas.id ? 'page' : undefined}
                          title={canvas.url}
                          onClick={() => open(canvas)}
                        >
                          <span class="truncate">{canvas.name}</span>
                        </Button>
                        <span class="dev-design__row-actions">
                          <Show when={props.openExternal}>
                            {(openExternal) => (
                              <ActionButton
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Open ${canvas.name} in your browser`}
                                tooltip="Open in your browser"
                                onClick={() => openExternal()(canvas.url)}
                              >
                                <ExternalLink aria-hidden="true" />
                              </ActionButton>
                            )}
                          </Show>
                          <ActionButton
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove ${canvas.name}`}
                            tooltip="Remove"
                            onClick={() => void remove(canvas)}
                          >
                            <X aria-hidden="true" />
                          </ActionButton>
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </nav>
        <section class="dev-design__agents" aria-labelledby="dev-design-agents">
          <h2 id="dev-design-agents" class="dev-design__group-title">
            Agents
          </h2>
          <For each={officialServerProviders}>
            {(provider) => (
              <ServerSwitch
                connection={officialConnection(state(), provider)}
                label={providerName(provider)}
                onChange={(connection, agents) =>
                  void save(setConnectionAgents(state(), connection, agents))
                }
              />
            )}
          </For>
          <For each={customConnections(state())}>
            {(connection) => (
              <div class="dev-design__server">
                <ServerSwitch
                  connection={connection}
                  label={connection.name}
                  onChange={(item, agents) => void save(setConnectionAgents(state(), item, agents))}
                />
                <ActionButton
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${connection.name}`}
                  tooltip="Remove"
                  onClick={() => void save(removeServer(state(), connection.name))}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </div>
            )}
          </For>
          <div>
            <Button variant="ghost" size="sm" onClick={() => setServerOpen(true)}>
              <Plus aria-hidden="true" />
              MCP server
            </Button>
          </div>
        </section>
      </aside>
      <section class="dev-design__canvas" aria-label={selected()?.name ?? 'Canvas'}>
        <Show
          when={selected()}
          fallback={
            <div class="dev-design--center">
              <Show
                when={saved.state !== 'errored'}
                fallback={
                  <EmptyState
                    announceAs="alert"
                    title="Design is unavailable"
                    detail={saved.error instanceof Error ? saved.error.message : ''}
                    action={() => void refetch()}
                    actionLabel="Try again"
                  />
                }
              >
                <EmptyState
                  icon={<Palette aria-hidden="true" />}
                  title={state().canvases.length ? 'Pick a canvas' : 'No canvases'}
                  detail="Claude Design, Figma, Canva or any https link."
                  action={() => setAddOpen(true)}
                  actionLabel="Add canvas"
                />
              </Show>
            </div>
          }
        >
          {(canvas) => (
            <Show
              when={!external(canvas())}
              fallback={
                <div class="dev-design--center">
                  <EmptyState
                    icon={<ExternalLink aria-hidden="true" />}
                    title="Opened in your browser"
                    detail="claude.ai's human check only passes there."
                    action={() => props.openExternal?.(canvas().url)}
                    actionLabel="Open again"
                  />
                </div>
              }
            >
              <BrowserPane context={browserContext} openRequest={openRequest} />
            </Show>
          )}
        </Show>
      </section>
      <AddCanvasDialog
        open={addOpen()}
        onOpenChange={setAddOpen}
        onAdd={async (url, name) => {
          const result = addCanvas(state(), {
            url,
            name,
            id: props.mintId?.() ?? mintCanvasId(),
          })
          if (!result.ok) return result.error
          if (result.state !== state() && !(await save(result.state))) return error()
          open(result.canvas)
          return undefined
        }}
      />
      <AddServerDialog
        open={serverOpen()}
        onOpenChange={setServerOpen}
        onAdd={async (name, url) => {
          const result = addServer(state(), { name, url })
          if (!result.ok) return result.error
          return (await save(result.state)) ? undefined : error()
        }}
      />
    </main>
  )
}

function ServerSwitch(props: {
  connection: DesignConnection
  label: string
  onChange(connection: DesignConnection, agents: boolean): void
}) {
  return (
    <Switch
      checked={props.connection.agents}
      onChange={(checked: boolean) => props.onChange(props.connection, checked)}
      label={props.label}
      title={props.connection.mcpUrl}
    />
  )
}

function AddCanvasDialog(props: {
  open: boolean
  onOpenChange(open: boolean): void
  onAdd(url: string, name: string): Promise<string | undefined>
}) {
  const [url, setUrl] = createSignal('')
  const [name, setName] = createSignal('')
  const [problem, setProblem] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const close = (open: boolean) => {
    if (!open) {
      setUrl('')
      setName('')
      setProblem(undefined)
    }
    props.onOpenChange(open)
  }
  return (
    <Dialog open={props.open} onOpenChange={close}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Add canvas</DialogTitle>
        </DialogHeader>
        <form
          class="dev-design__form"
          onSubmit={(event) => {
            event.preventDefault()
            setBusy(true)
            void props.onAdd(url(), name()).then((failure) => {
              setBusy(false)
              if (failure) setProblem(failure)
              else close(false)
            })
          }}
        >
          <FormField label="Link" controlId="dev-design-url" error={problem()}>
            <Input
              id="dev-design-url"
              type="url"
              required
              placeholder="https://claude.ai/design/…"
              value={url()}
              onInput={(event) => setUrl(event.currentTarget.value)}
            />
          </FormField>
          <FormField label="Name" controlId="dev-design-name">
            <Input
              id="dev-design-name"
              placeholder="Optional"
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </FormField>
          <DialogFooter>
            <Button type="submit" disabled={busy() || !url().trim()}>
              Add
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function AddServerDialog(props: {
  open: boolean
  onOpenChange(open: boolean): void
  onAdd(name: string, url: string): Promise<string | undefined>
}) {
  const [name, setName] = createSignal('')
  const [url, setUrl] = createSignal('')
  const [problem, setProblem] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const close = (open: boolean) => {
    if (!open) {
      setName('')
      setUrl('')
      setProblem(undefined)
    }
    props.onOpenChange(open)
  }
  return (
    <Dialog open={props.open} onOpenChange={close}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Add MCP server</DialogTitle>
        </DialogHeader>
        <form
          class="dev-design__form"
          onSubmit={(event) => {
            event.preventDefault()
            setBusy(true)
            void props.onAdd(name(), url()).then((failure) => {
              setBusy(false)
              if (failure) setProblem(failure)
              else close(false)
            })
          }}
        >
          <FormField label="Name" controlId="dev-design-server-name">
            <Input
              id="dev-design-server-name"
              placeholder="penpot"
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </FormField>
          <FormField label="URL" controlId="dev-design-server-url" error={problem()}>
            <Input
              id="dev-design-server-url"
              type="url"
              required
              placeholder="https://…/mcp"
              value={url()}
              onInput={(event) => setUrl(event.currentTarget.value)}
            />
          </FormField>
          <DialogFooter>
            <Button type="submit" disabled={busy() || !url().trim()}>
              Add
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
