import { createSignal } from 'solid-js'
import { Laptop } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'

import packageInfo from '../../../../package.json'
import { createAsyncResource } from '@adea-ai/state/async-resource'
import { nativeShell } from '../../../lib/native/shell'
import { appDiagnostics } from '../../../lib/remote-diagnostics'
import { loadRemoteMachines } from '../../../lib/remote-machines'
import { LinkList, LinkRow } from '../link-row'
import { RemotePage, RemoteSection } from '../shell/remote-page'

/** This app and browser, for a support message. The person sees exactly what is copied. */
export function DiagnosticsPage() {
  const [machines] = createAsyncResource(() => loadRemoteMachines().catch(() => undefined))
  const [copied, setCopied] = createSignal(false)
  const report = () => {
    const shell = nativeShell()
    const listed = machines.latest
    return appDiagnostics({
      version: packageInfo.version,
      ...(shell ? { shell: `${shell.channel}, bridge ${shell.bridge}` } : {}),
      standalone: window.matchMedia('(display-mode: standalone)').matches,
      online: navigator.onLine,
      userAgent: navigator.userAgent,
      language: navigator.language,
      viewport: `${window.innerWidth} × ${window.innerHeight}`,
      notifications: 'Notification' in window ? Notification.permission : 'not supported',
      ...(listed
        ? {
            machines: {
              online: listed.filter((machine) => machine.state === 'online').length,
              total: listed.length,
            },
          }
        : {}),
    })
  }
  const copy = () =>
    navigator.clipboard.writeText(report()).then(
      () => setCopied(true),
      () => toast.error('This browser did not allow the copy.')
    )
  return (
    <RemotePage title="Devices and diagnostics" back="/settings">
      <RemoteSection title="This device">
        <pre class="bg-muted rounded-lg p-3 text-xs wrap-anywhere whitespace-pre-wrap">
          {report()}
        </pre>
        <p class="text-muted-foreground text-xs">
          Names, keys, messages and addresses are never part of this.
        </p>
        <Button
          type="button"
          variant="outline"
          class="w-full md:w-auto"
          onClick={() => void copy()}
        >
          {copied() ? 'Copied' : 'Copy'}
        </Button>
      </RemoteSection>
      <LinkList label="Machines">
        <LinkRow
          to="/machines"
          icon={<Laptop aria-hidden="true" />}
          title="Machines"
          description="Each machine has its own diagnostics"
        />
      </LinkList>
    </RemotePage>
  )
}
