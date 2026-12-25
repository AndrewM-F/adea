import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMcpOps, RoamMcpServer } from '@adea-ai/types/roam/mcp'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Ellipsis } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { createRoamValue } from './live-value'
import { mcpErrorCopy, serverAbout, serverState } from './mcp-model'
import { McpServerDialog, type EditedMcpServer } from './mcp-server-dialog'
import { McpSignInDialog } from './mcp-sign-in-dialog'

type Target = Readonly<{ server: string; name: string }>

const toolCount = (count: number) => (count === 1 ? '1 tool' : `${count} tools`)

/** Does one change and says how it went. */
const act = async (work: () => Promise<unknown>, done?: string) => {
  try {
    await work()
    if (done) notifySuccess(done)
  } catch (error) {
    notifyError(mcpErrorCopy(error))
  }
}

/** The MCP servers this workspace's agents may use: their state, their tools, and changing them. */
export function RoamMcpSettings(props: { roam: RoamConnection<RoamMcpOps> }) {
  const servers = createRoamValue<RoamMcpOps, 'mcp.watch'>(
    () => props.roam,
    'mcp.watch',
    () => ({})
  )
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<EditedMcpServer>()
  const [signingIn, setSigningIn] = createSignal<Target>()
  const [removing, setRemoving] = createSignal<Target>()
  const [showing, setShowing] = createSignal<string>()
  const shown = () => servers.value()?.servers.find((one) => one.server === showing())

  const edit = ({ connection, name, server }: RoamMcpServer) => {
    if (!connection?.transport) return
    setEditing({ server, name, alias: connection.alias, transport: connection.transport })
  }

  return (
    <>
      <SettingsSection
        ref={keepFocus}
        title="MCP servers"
        help="Outside tools that agents in this workspace can use. An address or a program is only used once you add it here."
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
            Add server
          </Button>
        }
      >
        <Show when={servers.error()}>
          {(error) => (
            <SettingsRow label="Couldn’t read MCP servers" description={mcpErrorCopy(error())}>
              <Button type="button" variant="outline" size="sm" onClick={servers.retry}>
                Try again
              </Button>
            </SettingsRow>
          )}
        </Show>
        <Show
          when={servers.value()}
          fallback={
            <Show when={!servers.error()}>
              <div class="p-4">
                <LoadingSkeleton label="Reading MCP servers" count={2} />
              </div>
            </Show>
          }
        >
          {(list) => (
            <For
              each={list().servers}
              keyed={(server) => server.server}
              fallback={<EmptyDescription>No MCP servers yet.</EmptyDescription>}
            >
              {(server) => (
                <SettingsRow
                  label={server().name}
                  description={serverAbout(server())}
                  data-roam-mcp={server().server}
                >
                  <span class="flex flex-wrap items-center justify-end gap-2">
                    <StatusChip {...serverState(server())} />
                    <Show when={server().connection?.tools.length}>
                      {(count) => (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Show ${toolCount(count())} of ${server().name}`}
                          onClick={() => setShowing(server().server)}
                        >
                          {toolCount(count())}
                        </Button>
                      )}
                    </Show>
                    <Show when={server().connection?.status === 'signIn' && server().can?.signIn}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Sign in to ${server().name}`}
                        onClick={() => setSigningIn(server())}
                      >
                        Sign in
                      </Button>
                    </Show>
                    <Show when={server().from !== null}>
                      <Switch
                        checked={server().enabled}
                        aria-label={`Use ${server().name} in this workspace`}
                        onChange={(enabled: boolean) =>
                          void act(() =>
                            props.roam.call('mcp.setEnabled', { server: server().server, enabled })
                          )
                        }
                        children={false}
                      />
                    </Show>
                    <Show when={server().can?.reconnect || server().can?.configure}>
                      <DropdownMenu placement="bottom-end" gutter={4}>
                        <DropdownMenuTrigger
                          as={ActionButton}
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          tooltip="More"
                          aria-label={`More for ${server().name}`}
                        >
                          <Ellipsis aria-hidden="true" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent hideArrow>
                          <Show when={server().can?.reconnect}>
                            <DropdownMenuItem
                              onSelect={() =>
                                void act(() =>
                                  props.roam.call('mcp.reconnect', { server: server().server })
                                )
                              }
                            >
                              Reconnect
                            </DropdownMenuItem>
                          </Show>
                          <Show when={server().can?.signIn && server().connection?.signedIn}>
                            <DropdownMenuItem
                              onSelect={() =>
                                void act(
                                  () => props.roam.call('mcp.signOut', { server: server().server }),
                                  `You are signed out of ${server().name}.`
                                )
                              }
                            >
                              Sign out
                            </DropdownMenuItem>
                          </Show>
                          <Show when={server().can?.configure}>
                            <DropdownMenuItem onSelect={() => edit(server())}>
                              Edit
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => setRemoving(server())}>
                              Remove
                            </DropdownMenuItem>
                          </Show>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </Show>
                  </span>
                </SettingsRow>
              )}
            </For>
          )}
        </Show>
      </SettingsSection>
      <Show when={adding()}>
        <McpServerDialog roam={props.roam} onClose={() => setAdding(false)} />
      </Show>
      <Show when={editing()}>
        {(server) => (
          <McpServerDialog
            roam={props.roam}
            server={server()}
            onClose={() => setEditing(undefined)}
          />
        )}
      </Show>
      <Show when={signingIn()}>
        {(target) => (
          <McpSignInDialog
            roam={props.roam}
            server={target().server}
            name={target().name}
            onClose={() => setSigningIn(undefined)}
          />
        )}
      </Show>
      <Show when={shown()}>
        {(server) => (
          <ModalDialog
            open
            size="fit"
            title={`Tools of ${server().name}`}
            description={`What the server says about its tools. ${
              server().from === null ? 'Remove the server' : 'Turn the server off'
            } to keep agents from using them.`}
            onClose={() => setShowing(undefined)}
          >
            <ItemGroup listLabel="Tools">
              <For each={server().connection?.tools ?? []} keyed={(tool) => tool.name}>
                {(tool) => (
                  <ItemGroupEntry>
                    <ItemTitle>{tool().title || tool().name}</ItemTitle>
                    <Show when={tool().description}>
                      {(text) => <ItemDescription>{text()}</ItemDescription>}
                    </Show>
                  </ItemGroupEntry>
                )}
              </For>
            </ItemGroup>
          </ModalDialog>
        )}
      </Show>
      <AlertDialog
        open={removing() !== undefined}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <Show when={removing()}>
          {(target) => (
            <AlertDialogContent data-roam-remove-mcp="">
              <AlertDialogHeader>
                <AlertDialogTitle>{`Remove ${target().name}?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Agents here can no longer use its tools. Nothing on the server itself is deleted.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel as={Button} type="button" variant="outline">
                  Cancel
                </AlertDialogCancel>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => {
                    const { name, server } = target()
                    setRemoving(undefined)
                    void act(
                      () => props.roam.call('mcp.remove', { server }),
                      `${name} was removed.`
                    )
                  }}
                >
                  Remove
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          )}
        </Show>
      </AlertDialog>
    </>
  )
}
