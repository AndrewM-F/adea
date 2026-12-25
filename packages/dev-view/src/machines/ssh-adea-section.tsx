/*
 * An SSH machine's Adea, on its page in Settings › Machines: Set up when Adea is not connected
 * there yet, and once it is, its state with Start, Restart, Stop, Update and Logs, all over the
 * machine's SSH connection (dev.machine.adeaService). The SSH link is kept for exactly this.
 */
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type {
  MachineAdeaAction,
  MachineAdeaService,
  MachineAdeaStep,
} from '@adea-ai/types/dev-runtime'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Show, createSignal, onCleanup, onSettled } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import { executeDevUtilityCommand } from '../utility-command'
import {
  createDevUtilityFenceSource,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'
import { AdeaSetupDialog } from './adea-setup-dialog'
import { adeaSetupFailure } from './adea-setup'

const HELP =
  'ADEA on this machine, managed over SSH: start, stop, restart, update and read its logs from here.'

/** The state line under the row's label. */
export function adeaServiceLine(service: MachineAdeaService | undefined, failed = false): string {
  if (!service) return failed ? "Couldn't check" : 'Checking…'
  if (!service.installed) return 'Not installed'
  const state = service.running ? 'Running' : 'Stopped'
  return service.version ? `${state} · v${service.version}` : state
}

export function createSshAdeaController(
  readContext: DevUtilityContextReader,
  machine: () => string
) {
  const fences = createDevUtilityFenceSource(() => readContext())
  const [service, setService] = createSignal<MachineAdeaService>()
  const [busy, markBusy] = createCurrentSignal<MachineAdeaAction | undefined>(undefined)
  // Start gives way to Restart and Stop, and they to it.
  const setBusy = keepFocusWhile(markBusy, () =>
    document.querySelector<HTMLElement>(
      `[data-ssh-adea-actions="${CSS.escape(machine())}"] button:not(:disabled)`
    )
  )
  const [error, setError] = createSignal<string>()
  const [logs, setLogs] = createSignal<readonly string[]>()

  const act = async (action: MachineAdeaAction) => {
    const fence = fences.capture('scope')
    if (!fence || busy()) return
    setBusy(action)
    setError(undefined)
    try {
      const result = await executeDevUtilityCommand<MachineAdeaService>(
        fence,
        'dev.machine.adeaService',
        { machine: machine(), action }
      )
      setService(result)
      if (action === 'logs') setLogs(result.lines ?? [])
    } catch (failure) {
      if (!isDevUtilityContextChanged(failure)) setError(adeaSetupFailure(failure))
    } finally {
      setBusy(undefined)
    }
  }

  const runSetup = async (body: Record<string, unknown>) => {
    const fence = fences.capture('scope')
    return executeDevUtilityCommand<MachineAdeaStep>(fence, 'dev.machine.adeaSetup', body)
  }

  return { service, busy, error, logs, act, runSetup, dispose: () => fences.dispose() }
}

export function SshAdeaSection(props: {
  context: DevUtilityContextReader
  /** The SSH machine's Core name. */
  machine: string
  /** What the person calls it. */
  title: string
  /** Whether Adea there is already connected (paired directly or on the account). */
  connected: boolean
  /** After a finished setup: the machines list may have a new route. */
  onSetUp?: () => void
  openLink?: (url: string) => void
}) {
  const controller = createSshAdeaController(props.context, () => props.machine)
  createNoticeToast(() => controller.error(), { key: 'ssh-adea' })
  const [settingUp, setSettingUp] = createSignal(false)
  onCleanup(() => controller.dispose())
  onSettled(() => {
    if (props.connected) void controller.act('status')
  })
  const running = () => controller.service()?.running === true
  const action = (
    name: MachineAdeaAction,
    label: string,
    variant: 'outline' | 'default' = 'outline'
  ) => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={controller.busy() !== undefined}
      onClick={() => void controller.act(name)}
    >
      {label}
    </Button>
  )
  return (
    <SettingsSection title="ADEA" help={HELP} data-ssh-adea={props.machine}>
      <Show
        when={props.connected}
        fallback={
          <SettingsRow label="ADEA" description="Not set up">
            <Button type="button" size="sm" onClick={() => setSettingUp(true)}>
              Set up
            </Button>
          </SettingsRow>
        }
      >
        <SettingsRow
          label="ADEA"
          description={adeaServiceLine(controller.service(), controller.error() !== undefined)}
        >
          <span role="status" class="sr-only">
            {controller.service() ? `ADEA: ${adeaServiceLine(controller.service())}` : ''}
          </span>
          <span
            class="flex flex-wrap items-center justify-end gap-2"
            data-ssh-adea-actions={props.machine}
          >
            <Show when={!controller.service() && controller.error()}>
              {action('status', 'Retry')}
            </Show>
            <Show when={controller.service()?.installed}>
              <Show when={running()} fallback={action('start', 'Start', 'default')}>
                {action('restart', 'Restart')}
                {action('stop', 'Stop')}
              </Show>
              {action('update', 'Update')}
              {action('logs', 'Logs')}
            </Show>
            <Show when={controller.service() && !controller.service()?.installed}>
              <Button type="button" size="sm" onClick={() => setSettingUp(true)}>
                Set up
              </Button>
            </Show>
          </span>
        </SettingsRow>
      </Show>
      <Show when={controller.logs()}>
        {(lines) => (
          <pre
            role="region"
            tabindex={0}
            aria-label={`ADEA logs on ${props.title}`}
            class="max-h-64 overflow-auto p-4 font-mono text-xs text-muted-foreground"
          >
            {lines().length > 0 ? lines().join('\n') : 'No logs yet.'}
          </pre>
        )}
      </Show>
      <Show when={settingUp()}>
        <AdeaSetupDialog
          machine={props.machine}
          title={props.title}
          run={controller.runSetup}
          {...(props.openLink ? { openLink: props.openLink } : {})}
          onClose={(finished) => {
            setSettingUp(false)
            if (finished) props.onSetUp?.()
          }}
        />
      </Show>
    </SettingsSection>
  )
}
