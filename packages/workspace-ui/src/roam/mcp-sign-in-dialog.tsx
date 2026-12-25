import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMcpOps, RoamMcpSignIn } from '@adea-ai/types/roam/mcp'
import { Button } from '@adea-ai/ui/components/ui/button'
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
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { mcpErrorCopy } from './mcp-model'
import { webAddress } from './web-address'

type Working = Extract<RoamMcpSignIn, { state: 'working' }>

/** Signs a person in to an MCP server in their browser. Closing the dialog ends the sign-in. */
export function McpSignInDialog(props: {
  roam: RoamConnection<RoamMcpOps>
  server: string
  name: string
  onClose: () => void
}) {
  const { roam, server, name } = untrack(() => ({ ...props }))
  const [step, setStep] = createSignal<Working>()
  const [problem, setProblem] = createSignal<string>()
  // Stays until Try again or Cancel: it is why the dialog offers them.
  createNoticeToast(problem, { key: 'roam-mcp-sign-in', persistent: true })
  const [answer, setAnswer] = createSignal('')
  const [opened, setOpened] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let stop: (() => void) | undefined
  let attempt: string | undefined
  let closed = false
  /** Asked for, and Roam has not named the attempt yet. */
  let waiting = false

  const cancel = (id: string) =>
    void roam.call('mcp.cancelSignIn', { attempt: id }).catch(() => undefined)
  const fail = (error: unknown) => {
    attempt = undefined
    waiting = false
    if (closed) return
    setStep(undefined)
    setProblem(mcpErrorCopy(error))
  }
  const begin = () => {
    stop?.()
    attempt = undefined
    waiting = true
    setStep(undefined)
    setProblem(undefined)
    setAnswer('')
    setOpened(false)
    stop = roam.watch(
      'mcp.signIn',
      { server },
      {
        onEvent: (event) => {
          if (closed) {
            if (event.state === 'working') cancel(event.attempt)
            stop?.()
            return
          }
          if (event.state === 'working') {
            if (event.url && !webAddress(event.url)) {
              cancel(event.attempt)
              fail(new RoamError('refused', 'sign_in_address'))
              stop?.()
              return
            }
            attempt = event.attempt
            waiting = false
            setStep(event)
            return
          }
          attempt = undefined
          waiting = false
          closed = true
          notifySuccess(`You are signed in to ${name}.`)
          props.onClose()
        },
        onEnd: fail,
      }
    )
  }
  onSettled(begin)
  onCleanup(() => {
    // The attempt goes on in Roam after the watch stops, so an abandoned one is ended here. One that
    // has no name yet is ended by its first event.
    if (attempt) cancel(attempt)
    closed = true
    if (!waiting) stop?.()
  })

  const send = async () => {
    const asked = step()?.prompt
    if (!asked || !answer().trim() || busy()) return
    setBusy(true)
    try {
      await roam.call('mcp.answerSignIn', { prompt: asked.prompt, value: answer().trim() })
      setAnswer('')
    } catch (error) {
      setProblem(mcpErrorCopy(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent size="md" data-roam-mcp-sign-in="">
        <DialogHeader>
          <DialogTitle>{`Sign in to ${name}`}</DialogTitle>
          <DialogDescription>
            Agents here use the server as you. They never see your sign-in, and you can sign out
            whenever you want.
          </DialogDescription>
        </DialogHeader>
        <Show when={!problem() && !step()?.url}>
          <LoadingBar label="Starting the sign-in" />
        </Show>
        <Show when={opened() && step()?.prompt && !problem()}>
          <form
            id="roam-mcp-answer"
            class="flex items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void send()
            }}
          >
            <FormField
              class="min-w-0 flex-1"
              label="Code or address"
              hint="Only if the browser shows one, or ends on a page that doesn’t load."
            >
              <Input
                value={answer()}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => setAnswer(event.currentTarget.value)}
              />
            </FormField>
          </form>
        </Show>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            Cancel
          </Button>
          <Show when={problem()}>
            <Button type="button" onClick={begin}>
              Try again
            </Button>
          </Show>
          <Show when={answer().trim() && !problem()}>
            <Button type="submit" form="roam-mcp-answer" variant="outline" disabled={busy()}>
              Send code
            </Button>
          </Show>
          <Show when={!problem() && step()?.url}>
            {(url) => (
              <Button
                as="a"
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpened(true)}
              >
                Open sign-in page
              </Button>
            )}
          </Show>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
