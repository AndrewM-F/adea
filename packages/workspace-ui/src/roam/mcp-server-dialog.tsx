import { notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMcpOps, RoamMcpTransport } from '@adea-ai/types/roam/mcp'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { createSignal, Show } from 'solid-js'

import { commandText, mcpErrorCopy, sameTransport } from './mcp-model'

export type EditedMcpServer = Readonly<{
  server: string
  name: string
  alias: string
  transport: RoamMcpTransport
}>

/**
 * Adds an MCP server, or changes one. A program runs on the person's computer, so its exact command
 * is shown for a separate yes before anything is saved or started.
 */
export function McpServerDialog(props: {
  roam: RoamConnection<RoamMcpOps>
  /** The server to change; a new one without it. */
  server?: EditedMcpServer
  onClose: () => void
}) {
  // The dialog opens once per server, so its fields start from the values it opened with.
  const start = props.server
  const program = start?.transport.kind === 'stdio' ? start.transport : undefined
  const [kind, setKind] = createSignal<RoamMcpTransport['kind']>(start?.transport.kind ?? 'http')
  const [name, setName] = createSignal('')
  const [url, setUrl] = createSignal(start?.transport.kind === 'http' ? start.transport.url : '')
  const [command, setCommand] = createSignal(program?.command ?? '')
  const [args, setArgs] = createSignal(program?.args.join('\n') ?? '')
  const [folder, setFolder] = createSignal(program?.folder ?? '')
  const [alias, setAlias] = createSignal(start?.alias ?? '')
  const [asking, setAsking] = createSignal<Extract<RoamMcpTransport, { kind: 'stdio' }>>()
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const [unnamed, setUnnamed] = createSignal(false)

  const typed = (): RoamMcpTransport => {
    if (kind() === 'http') return { kind: 'http', url: url().trim() }
    const place = folder().trim()
    return {
      kind: 'stdio',
      command: command().trim(),
      args: args()
        .split('\n')
        .filter((line) => line !== ''),
      ...(place ? { folder: place } : {}),
    }
  }

  const save = async (transport: RoamMcpTransport, allowProgram?: true) => {
    if (busy()) return
    setBusy(true)
    setProblem(undefined)
    const approval = allowProgram ? { allowProgram } : {}
    const called = start?.name ?? name().trim()
    try {
      if (start) {
        await props.roam.call('mcp.configure', {
          server: start.server,
          ...(sameTransport(start.transport, transport) ? {} : { transport, ...approval }),
          ...(alias().trim() === start.alias ? {} : { alias: alias().trim() }),
        })
      } else {
        await props.roam.call('mcp.add', { name: called, transport, ...approval })
      }
      notifySuccess(start ? `${called} was updated.` : `${called} was added.`)
      props.onClose()
    } catch (error) {
      setAsking(undefined)
      setProblem(mcpErrorCopy(error))
    } finally {
      setBusy(false)
    }
  }
  const submit = () => {
    if (!start && !name().trim()) return setUnnamed(true)
    const transport = typed()
    if (transport.kind === 'http') {
      if (!/^https?:\/\/\S+$/.test(transport.url))
        return setProblem(mcpErrorCopy({ reason: 'address' }))
      return save(transport)
    }
    if (!transport.command) return setProblem('Type the program to start.')
    if (start && sameTransport(start.transport, transport)) return save(transport)
    setProblem(undefined)
    return setAsking(transport)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy() && props.onClose()}>
      <DialogContent size="md" data-roam-mcp-server="">
        <Show
          when={asking()}
          fallback={
            <>
              <DialogHeader>
                <DialogTitle>{start ? `Edit ${start.name}` : 'Add MCP server'}</DialogTitle>
                <DialogDescription>
                  Agents in this workspace can use its tools once it is connected.
                </DialogDescription>
              </DialogHeader>
              <form
                id="roam-mcp-server"
                class="flex flex-col gap-4"
                onSubmit={(event) => {
                  event.preventDefault()
                  void submit()
                }}
              >
                <Show when={!start}>
                  <FormField label="Name" error={unnamed() ? 'Give the server a name.' : ''}>
                    <Input
                      value={name()}
                      maxlength={200}
                      placeholder="Records"
                      autocomplete="off"
                      onInput={(event) => {
                        setUnnamed(false)
                        setName(event.currentTarget.value)
                      }}
                    />
                  </FormField>
                </Show>
                <FormField label="Connects through">
                  <NativeSelect
                    value={kind()}
                    options={[
                      { value: 'http', label: 'Web address' },
                      { value: 'stdio', label: 'Program on this computer' },
                    ]}
                    onChange={(event) => {
                      setProblem(undefined)
                      setKind(event.currentTarget.value === 'stdio' ? 'stdio' : 'http')
                    }}
                  />
                </FormField>
                <Show
                  when={kind() === 'stdio'}
                  fallback={
                    <FormField label="Address" error={problem() ?? ''}>
                      <Input
                        value={url()}
                        placeholder="https://example.com/mcp"
                        autocomplete="off"
                        spellcheck={false}
                        onInput={(event) => {
                          setProblem(undefined)
                          setUrl(event.currentTarget.value)
                        }}
                      />
                    </FormField>
                  }
                >
                  <FormField label="Program" error={problem() ?? ''}>
                    <Input
                      value={command()}
                      placeholder="npx"
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(event) => {
                        setProblem(undefined)
                        setCommand(event.currentTarget.value)
                      }}
                    />
                  </FormField>
                  <FormField
                    label="Arguments"
                    hint="One per line. Don’t put a password or a key here."
                  >
                    <Textarea
                      value={args()}
                      rows={3}
                      spellcheck={false}
                      onInput={(event) => setArgs(event.currentTarget.value)}
                    />
                  </FormField>
                  <FormField label="Folder" hint="Leave empty for the home folder.">
                    <Input
                      value={folder()}
                      placeholder="~/projects/records"
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(event) => setFolder(event.currentTarget.value)}
                    />
                  </FormField>
                </Show>
                <Show when={start}>
                  <FormField
                    label="Tool name prefix"
                    hint="Agents see its tools under this name. Leave empty to use the server’s name."
                  >
                    <Input
                      value={alias()}
                      maxlength={100}
                      placeholder={start?.name ?? ''}
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(event) => setAlias(event.currentTarget.value)}
                    />
                  </FormField>
                </Show>
              </form>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy()} onClick={props.onClose}>
                  Cancel
                </Button>
                <Button type="submit" form="roam-mcp-server" disabled={busy()}>
                  {start ? 'Save' : 'Add'}
                </Button>
              </DialogFooter>
            </>
          }
        >
          {(transport) => (
            <>
              <DialogHeader>
                <DialogTitle>Allow this program?</DialogTitle>
                <DialogDescription>
                  Pi Roam starts it on this computer, now and whenever it is needed. It can do
                  anything your account can do here. Allow it only if you trust it.
                </DialogDescription>
              </DialogHeader>
              <CodeBlock
                code={commandText(transport().command, transport().args)}
                title={transport().folder ?? 'Home folder'}
                complete
                maxHeight={240}
                wrap
                data-roam-mcp-command=""
              />
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => setAsking(undefined)}
                >
                  Back
                </Button>
                <Button
                  type="button"
                  disabled={busy()}
                  onClick={() => void save(transport(), true)}
                >
                  Allow and start
                </Button>
              </DialogFooter>
            </>
          )}
        </Show>
      </DialogContent>
    </Dialog>
  )
}
