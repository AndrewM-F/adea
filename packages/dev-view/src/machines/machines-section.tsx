/*
 * Agents pane Machines section: binds the controller to the pure pane. The
 * section owns no authority; an unavailable runtime renders nothing here (the
 * pane around it already says so).
 */
import '@adea-ai/app-ui/dev-view.css'
import { Show } from 'solid-js'

import type { AdeaInstall } from '@adea-ai/types/dev-runtime'
import type { DevUtilityContextReader } from '../utility-context'
import { createMachinesController } from './machines-controller'
import { MachinesPane, type MachinesSectionParts } from './machines-pane'
import type { DirectoryEntry, MachinePage } from './machine-directory'
import { type JSX } from '@solidjs/web'
import { pathBrowseFor } from '../path-picker/path-browser'

export type MachinesSectionProps = {
  context: DevUtilityContextReader
  /** `settings` draws it as Settings › Machines › Your machines; the Agents pane keeps its own heading. */
  variant?: 'pane' | 'settings'
  /** Opens a machine's Execution or Agents page; Settings passes it, the Agents pane does not. */
  onOpenMachinePage?: (machineId: string, page: MachinePage) => void
  /** Settings: draws the Your machines section around its parts (see MachinesPane). */
  frame?: (parts: MachinesSectionParts) => JSX.Element
  /** Settings: rows the frame draws itself. */
  hideEntry?: (entry: DirectoryEntry) => boolean
  /** The install of Adea this computer runs, for This computer's chip. */
  thisInstall?: AdeaInstall | undefined
}

export function MachinesSection(props: MachinesSectionProps) {
  const machines = createMachinesController(() => props.context())
  // The Key file field's folder typeahead, on this device.
  const browse = pathBrowseFor(
    (command) => props.context().runtime.execute(command),
    () => props.context().scope ?? props.context().runtime.preferenceScope?.()
  )
  return (
    <Show when={props.context().runtime.state().status === 'ready'}>
      <MachinesPane
        variant={props.variant ?? 'pane'}
        machines={machines.machines()}
        direct={machines.direct()}
        roots={machines.roots()}
        readError={machines.readError()}
        actionError={machines.actionError()}
        busy={machines.busy()}
        add={machines.add()}
        configHosts={machines.configHosts()}
        clientOnly={machines.clientOnly()}
        onOpenAdd={() => {
          if (!machines.clientOnly()) void machines.loadConfigHosts()
        }}
        gitStatus={machines.gitStatus}
        onStartAdd={(draft) => void machines.startAdd(draft)}
        onAddAll={(drafts) => void machines.addAll(drafts)}
        onDescribe={(refs, patch) => void machines.describe(refs, patch)}
        onApproveHostKey={(draft, offer) => void machines.approveHostKey(draft, offer)}
        onInstall={(draft) => void machines.installAndAdd(draft)}
        onCancelAdd={machines.cancelAdd}
        onReconnect={(name) => void machines.reconnect(name)}
        onRemove={(name) => void machines.remove(name)}
        onAddRoot={(machine, path) => void machines.addRoot(machine, path)}
        onRemoveRoot={(rootId) => void machines.removeRoot(rootId)}
        onCheckGit={(rootId) => void machines.checkGit(rootId)}
        onPair={(invite, name, options) => void machines.pairDirect(invite, name, options)}
        onCheckDirect={(id) => void machines.checkDirect(id)}
        onRemoveDirect={(id) => void machines.removeDirect(id)}
        onUseDirect={(id) => void machines.useDirect(id)}
        prompts={machines.prompts()}
        onAnswerPrompt={(id, secret) => void machines.answerPrompt(id, secret)}
        browse={browse}
        peers={machines.peers()}
        onRefreshPeers={() => void machines.refreshPeers()}
        nearby={machines.nearby()}
        watchNearby={machines.watchNearby}
        onPairNearby={(machine, code, name, options) =>
          void machines.pairNearby(machine, code, name, options)
        }
        adeaSetup={machines.adeaSetup}
        adeaService={machines.adeaService}
        onAdeaChanged={machines.reload}
        {...(props.onOpenMachinePage ? { onOpenMachinePage: props.onOpenMachinePage } : {})}
        {...(props.frame ? { frame: props.frame } : {})}
        {...(props.hideEntry ? { hideEntry: props.hideEntry } : {})}
        thisInstall={props.thisInstall}
      />
    </Show>
  )
}
