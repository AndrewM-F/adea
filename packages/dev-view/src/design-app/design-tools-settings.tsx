/*
 * Settings › Machines › Connections › Design tools: the design tools' MCP servers every harness
 * launch on this computer receives. Figma and Canva are offered as switches; any other server can
 * be added by URL. Saved through `dev.design.save`; the Design canvas itself is the Design app
 * from the App Library.
 */
import type { DesignConnection, DesignState } from '@adea-ai/types/dev-runtime'
import { emptyDesignState } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Plus, X } from '@lucide/solid'
import { For, Show, createSignal } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import type { DevRuntimeService } from '../platform'
import { createShownResource } from '../shown-resource'
import { createDesignClient, type DesignClient } from './client'
import {
  addServer,
  customConnections,
  officialConnection,
  officialServerProviders,
  providerName,
  removeServer,
  setConnectionAgents,
} from './model'

export type DesignToolsSettingsProps = Readonly<{ runtime?: DevRuntimeService }>

export function DesignToolsSettings(props: DesignToolsSettingsProps) {
  const scope = () => props.runtime?.preferenceScope?.()
  const ready = () => props.runtime?.state().status === 'ready' && scope() !== undefined
  return (
    <Show
      when={ready() && props.runtime}
      fallback={
        <SettingsSection title="Design tools">
          <EmptyDescription role="status">
            Design tools need ADEA Desktop on this computer.
          </EmptyDescription>
        </SettingsSection>
      }
    >
      {(runtime) => <DesignToolsReady client={createDesignClient(runtime(), scope)} />}
    </Show>
  )
}

function DesignToolsReady(props: { client: DesignClient }) {
  const [saved, { mutate }] = createShownResource(() => props.client.state())
  const state = (): DesignState => saved() ?? emptyDesignState
  const [error, setError] = createSignal<string>()
  const [serverOpen, setServerOpen] = createSignal(false)
  createNoticeToast(error, { key: 'design-tools-save-error' })
  createNoticeToast(() => saved.error !== undefined && 'Design tools could not load.', {
    key: 'design-tools-load-error',
  })

  // The state is saved whole, so each change waits its turn and starts from what is saved now: the
  // list shown can be a read that failed, or older than another window's change.
  let turn: Promise<unknown> = Promise.resolve()
  let waiting = 0
  /** Resolves to why the change was not saved. */
  async function change(
    update: (current: DesignState) => DesignState
  ): Promise<string | undefined> {
    const before = saved.latest
    waiting += 1
    try {
      if (before) mutate(update(before))
      const run = turn.then(async () => props.client.save(update(await props.client.state())))
      turn = run.catch(() => undefined)
      const stored = await run
      // A later change is already shown, and answers next.
      if (waiting === 1) mutate(stored)
      return undefined
    } catch (failure) {
      if (before) mutate(before)
      return failure instanceof Error ? failure.message : 'Design tools could not save.'
    } finally {
      waiting -= 1
    }
  }
  const apply = (update: (current: DesignState) => DesignState) => {
    setError(undefined)
    void change(update).then(setError)
  }

  const toggle = (connection: DesignConnection, agents: boolean) =>
    apply((current) => setConnectionAgents(current, connection, agents))

  return (
    <SettingsSection
      title="Design tools"
      help="MCP servers every agent on this computer can use. Each agent signs in to them itself."
    >
      <For each={officialServerProviders}>
        {(provider) => {
          const connection = () => officialConnection(state(), provider)
          return (
            <SettingsRow label={providerName(provider)} description={connection().mcpUrl}>
              <Switch
                checked={connection().agents}
                onChange={(checked: boolean) => toggle(connection(), checked)}
                aria-label={`${providerName(provider)} for agents`}
              />
            </SettingsRow>
          )
        }}
      </For>
      <For each={customConnections(state())} keyed={(connection) => connection.name}>
        {(connection) => (
          <SettingsRow label={connection().name} description={connection().mcpUrl}>
            <span class="flex items-center gap-1">
              <Switch
                checked={connection().agents}
                onChange={(checked: boolean) => toggle(connection(), checked)}
                aria-label={`${connection().name} for agents`}
              />
              <ActionButton
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${connection().name}`}
                tooltip="Remove"
                onClick={() => apply((current) => removeServer(current, connection().name))}
              >
                <X aria-hidden="true" />
              </ActionButton>
            </span>
          </SettingsRow>
        )}
      </For>
      <SettingsRow label="Other servers">
        <Button type="button" variant="outline" size="sm" onClick={() => setServerOpen(true)}>
          <Plus aria-hidden="true" />
          MCP server
        </Button>
      </SettingsRow>
      <AddServerDialog
        open={serverOpen()}
        onOpenChange={setServerOpen}
        onAdd={(name, url) =>
          change((current) => {
            const result = addServer(current, { name, url })
            if (!result.ok) throw new Error(result.error)
            return result.state
          })
        }
      />
    </SettingsSection>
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
          class="flex flex-col gap-3"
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
          <FormField label="Name" controlId="design-tools-server-name">
            <Input
              id="design-tools-server-name"
              placeholder="penpot"
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </FormField>
          <FormField label="URL" controlId="design-tools-server-url" error={problem()}>
            <Input
              id="design-tools-server-url"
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
