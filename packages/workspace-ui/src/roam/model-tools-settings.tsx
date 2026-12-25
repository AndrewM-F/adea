// Settings › Machines › Octy, Model tools: whether agents may call other models by themselves, to make
// images or to sort text. Off until a person turns one on, because each call is paid with their
// provider key.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamModelTool, RoamModelToolsOps } from '@adea-ai/types/roam/model-tools'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createSignal, For, Show } from 'solid-js'

import { RoamLoading } from './roam-loading'
import { followRoamOp } from './session-follow'
import { isRoamOff, roamErrorText } from './setup-state'

const TOOLS: readonly { tool: RoamModelTool; label: string; description: string }[] = [
  {
    tool: 'images',
    label: 'Make images',
    description: 'Agents can create and edit images with an image model you have.',
  },
  {
    tool: 'classifiers',
    label: 'Sort and check text',
    description: 'Agents can ask a classifier model to label or check text.',
  },
]

export function RoamModelToolsSettings(props: {
  connection: RoamConnection<RoamModelToolsOps>
  workspace?: string
  /** This computer's Pi Roam, to say so when it didn't start. */
  host?: (action: RoamHostAction) => Promise<RoamHostStatus>
}) {
  const place = () => (props.workspace ? { workspace: props.workspace } : {})
  const status = followRoamOp<RoamModelToolsOps, 'modelTools.status'>(
    () => props.connection,
    'modelTools.status',
    place
  )
  const [saving, setSaving] = createSignal<RoamModelTool>()

  // Not the signal: a second press can come before it has settled.
  let running = false
  const change = async (tool: RoamModelTool, on: boolean) => {
    if (running) return
    running = true
    setSaving(tool)
    try {
      // The watch brings the new state: a switch never shows what Roam did not confirm.
      await props.connection.call(on ? 'modelTools.enable' : 'modelTools.disable', {
        ...place(),
        tool,
      })
    } catch (error) {
      notifyError(on ? 'The tool stays off' : 'The tool is still on', {
        description: roamErrorText(error),
      })
    } finally {
      running = false
      setSaving(undefined)
    }
  }

  const description = () => {
    const current = status.value()
    if (current && !current.editable && !current.inherited)
      return 'A workspace owner decides which model tools agents can use here.'
    return 'Each use is paid with your own provider and counts toward the conversation’s usage.'
  }

  return (
    <Show when={!isRoamOff(status.ended()) && status.value()?.available !== false}>
      <SettingsSection
        title="Model tools"
        description={description()}
        bodyLayout={status.value() || status.ended() ? 'rows' : 'content'}
      >
        <Show
          when={!status.ended()}
          fallback={
            <SettingsRow label="Model tools could not be read">
              <Button type="button" variant="outline" size="sm" onClick={() => status.retry()}>
                Try again
              </Button>
            </SettingsRow>
          }
        >
          <Show
            when={status.value()}
            fallback={<RoamLoading label="Loading model tools" count={2} host={props.host} />}
          >
            {(current) => (
              <For each={TOOLS}>
                {({ tool, label, description: detail }) => (
                  <SettingsRow label={label} description={detail}>
                    <Switch
                      aria-label={label}
                      checked={current().on.includes(tool)}
                      disabled={
                        saving() !== undefined || (!current().editable && !current().inherited)
                      }
                      onChange={(on: boolean) => void change(tool, on)}
                      children={false}
                    />
                  </SettingsRow>
                )}
              </For>
            )}
          </Show>
        </Show>
      </SettingsSection>
    </Show>
  )
}
