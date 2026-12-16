import './harness.css'
import { createSignal, Show } from 'solid-js'
import { render } from '@solidjs/web'
import { AboutDialog } from '@adea-ai/ui/components/composites/about-dialog'
import {
  CreateWorkspaceDialog,
  RenameConversationDialog,
} from '../../../../packages/workspace-ui/src/create-workspace-dialogs'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Toaster } from '@adea-ai/ui/components/ui/toast'

function Harness() {
  const [kind, setKind] = createSignal('')
  const [calls, setCalls] = createSignal<unknown[]>([])
  const [fail, setFail] = createSignal(true)
  const save = async (value: unknown) => {
    setCalls((previous) => [...previous, value])
    if (fail()) throw new Error('Scripted request failure')
  }
  const close = () => setKind('')
  return (
    <>
      <Button onClick={() => setKind('workspace')}>Open workspace</Button>
      <Button onClick={() => setKind('rename')}>Open rename</Button>
      <Button onClick={() => setKind('about')}>Open about</Button>
      <Input aria-label="Shared input reference" value="Reference" />
      <output aria-label="Requests">{JSON.stringify(calls())}</output>
      <Show when={kind() === 'workspace'}>
        <CreateWorkspaceDialog open busy={false} onClose={close} onCreate={save} />
      </Show>
      <Show when={kind() === 'rename'}>
        <RenameConversationDialog
          open
          busy={false}
          initialTitle="Original"
          onClose={close}
          onSave={save}
        />
      </Show>
      <Show when={kind() === 'about'}>
        <AboutDialog
          appName="ADEA"
          appIcon="/icon.svg"
          copyright="Copyright © 2026 Andrew Mahoney-Fernandes"
          open
          onOpenChange={(next) => {
            if (!next) close()
          }}
          platform="desktop"
          sourceUrl="https://github.com/adea-ai/adea"
          version="0.61.7"
        />
      </Show>
      <Button id="allow-success" onClick={() => setFail(false)}>
        Allow success
      </Button>
      <Toaster />
    </>
  )
}
render(() => <Harness />, document.querySelector('#harness-root')!)
