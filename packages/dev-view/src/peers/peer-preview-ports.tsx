import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { PortRecord, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_peer_previewClose,
  devOperationMetadataFor_dev_peer_previewOpen,
  devOperationMetadataFor_dev_resources_ports,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { Button } from '@adea-ai/ui/components/ui/button'
import { For, Show, createEffect, createSignal, createUniqueId, onCleanup, untrack } from 'solid-js'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { createCurrentSignal } from '../current-signal'
import type { DevRuntimeService } from '../platform'
import type { PeerSessionRef } from './peer-session-controller'

type Endpoint = Readonly<{ id: string; url: string; scope: Scope }>

export function PeerPreviewPorts(props: { runtime: DevRuntimeService; session: PeerSessionRef }) {
  const [ports, setPorts] = createSignal<readonly PortRecord[]>()
  const [preview, setPreview] = createCurrentSignal<Endpoint>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: `dev-peer-preview-${createUniqueId()}` })
  let selection = 0

  async function close(endpoint: Endpoint) {
    const reply = await props.runtime.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_peer_previewClose, {
        scope: endpoint.scope,
        body: { previewId: endpoint.id },
      })
    )
    if (!reply.ok) throw reply
  }

  function release() {
    selection += 1
    const endpoint = untrack(preview)
    if (endpoint) void close(endpoint).catch(() => undefined)
  }

  function clear() {
    release()
    setPreview(undefined)
    setPorts(undefined)
    setBusy(false)
    setError(undefined)
  }

  createEffect(
    () => JSON.stringify(props.session),
    (next, prior) => {
      if (prior !== undefined && next !== prior) clear()
    }
  )
  onCleanup(release)

  async function scan() {
    const revision = ++selection
    const { scope, sessionId, worktreeId } = props.session
    setBusy(true)
    setError(undefined)
    try {
      const reply = await props.runtime.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_resources_ports, {
          scope,
          body: { runtimeSessionId: sessionId, worktreeId },
        })
      )
      if (revision !== selection) return
      if (!reply.ok) {
        setPorts(undefined)
        setError(reply.error.message)
        return
      }
      const { items } = reply.value as { items: readonly PortRecord[] }
      setPorts(
        items.filter(
          (item) =>
            item.runtimeSessionId === sessionId &&
            item.scope.accountId === scope.accountId &&
            item.scope.workspaceId === scope.workspaceId &&
            item.scope.runtimeNodeId === scope.runtimeNodeId &&
            item.owner === 'adea' &&
            item.state === 'observed'
        )
      )
    } catch {
      if (revision === selection) setError('Could not read ports on this machine.')
    } finally {
      if (revision === selection) setBusy(false)
    }
  }

  async function open(port: PortRecord) {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) return
    const revision = ++selection
    const { machineId, sessionId, worktreeId } = props.session
    const old = preview()
    setBusy(true)
    setError(undefined)
    try {
      if (old) await close(old)
      if (revision !== selection) return
      setPreview(undefined)
      const reply = await props.runtime.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_peer_previewOpen, {
          scope,
          body: { machineId, runtimeSessionId: sessionId, worktreeId, listenerId: port.id },
        })
      )
      if (!reply.ok) {
        if (revision === selection) setError(reply.error.message)
        return
      }
      const endpoint = { ...(reply.value as Omit<Endpoint, 'scope'>), scope }
      if (revision !== selection) {
        await close(endpoint)
        return
      }
      setPreview(endpoint)
      window.open(endpoint.url, '_blank', 'noopener,noreferrer')
    } catch {
      if (revision === selection) setError('Could not open the remote preview.')
    } finally {
      if (revision === selection) setBusy(false)
    }
  }

  return (
    <section aria-label="Dev server ports" class="mx-3 mb-2 flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy()} onClick={() => void scan()}>
        Find dev servers
      </Button>
      <Show when={ports()} keyed>
        {(found) => (
          <>
            <Show when={!found.length}>
              <span class="text-xs text-muted-foreground" role="status">
                No session dev servers found.
              </span>
            </Show>
            <For each={found}>
              {(port) => (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => void open(port)}
                >
                  Preview port {port.port}
                </Button>
              )}
            </For>
          </>
        )}
      </Show>
      <Show when={preview()} keyed>
        {(endpoint) => (
          <Button
            size="sm"
            variant="outline"
            disabled={busy()}
            onClick={async () => {
              const revision = selection
              setBusy(true)
              try {
                await close(endpoint)
                if (revision === selection) setPreview(undefined)
              } catch {
                if (revision === selection) setError('Could not close the preview.')
              } finally {
                if (revision === selection) setBusy(false)
              }
            }}
          >
            Close preview
          </Button>
        )}
      </Show>
    </section>
  )
}
