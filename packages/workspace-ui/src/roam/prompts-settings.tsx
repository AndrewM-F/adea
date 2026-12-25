import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInstructions, RoamPromptOps } from '@adea-ai/types/roam/prompts'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { createSignal, For, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { InstructionsDialog, type EditedInstructions } from './instructions-dialog'
import { createRoamValue } from './live-value'
import { FILE_ROWS, promptErrorCopy } from './prompts-model'

/** Does one change and says how it went. */
const act = async (work: () => Promise<unknown>, done?: string) => {
  try {
    await work()
    if (done) notifySuccess(done)
  } catch (error) {
    notifyError(promptErrorCopy(error))
  }
}

/** What this workspace's agents are told: written instructions in order, and which files count. */
export function RoamPromptsSettings(props: { roam: RoamConnection<RoamPromptOps> }) {
  const prompts = createRoamValue<RoamPromptOps, 'prompts.watch'>(
    () => props.roam,
    'prompts.watch',
    () => ({})
  )
  const [adding, setAdding] = createSignal(false)
  const [opened, setOpened] = createSignal<EditedInstructions>()
  const [removing, setRemoving] = createSignal<RoamInstructions>()

  const open = ({ canEdit, instructions, name, text }: RoamInstructions) => {
    if (text !== null) setOpened({ instructions, name, text, canEdit })
  }

  return (
    <>
      <SettingsSection
        ref={keepFocus}
        title="Instructions"
        help="Agents get these texts from top to bottom. A later one wins where two disagree."
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
            Add instructions
          </Button>
        }
      >
        <Show when={prompts.error()}>
          {(error) => (
            <SettingsRow label="Couldn’t read instructions" description={promptErrorCopy(error())}>
              <Button type="button" variant="outline" size="sm" onClick={prompts.retry}>
                Try again
              </Button>
            </SettingsRow>
          )}
        </Show>
        <Show
          when={prompts.value()}
          fallback={
            <Show when={!prompts.error()}>
              <div class="p-4">
                <LoadingSkeleton label="Reading instructions" count={2} />
              </div>
            </Show>
          }
        >
          {(shown) => (
            <For
              each={shown().instructions}
              keyed={(item) => item.instructions}
              fallback={<EmptyDescription>No instructions yet.</EmptyDescription>}
            >
              {(item) => (
                <SettingsRow
                  label={item().name}
                  description={
                    item().from === null ? 'Set in this workspace.' : 'Set outside this workspace.'
                  }
                  data-roam-instructions={item().instructions}
                >
                  <span class="flex flex-wrap items-center justify-end gap-2">
                    <Show when={item().text !== null}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`${item().canEdit ? 'Edit' : 'View'} ${item().name}`}
                        onClick={() => open(item())}
                      >
                        {item().canEdit ? 'Edit' : 'View'}
                      </Button>
                    </Show>
                    <Show
                      when={item().from !== null}
                      fallback={
                        <Show when={item().canEdit}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Remove ${item().name}`}
                            onClick={() => setRemoving(item())}
                          >
                            Remove
                          </Button>
                        </Show>
                      }
                    >
                      <Switch
                        checked={item().enabled}
                        aria-label={`Use ${item().name} in this workspace`}
                        onChange={(enabled: boolean) =>
                          void act(() =>
                            props.roam.call('prompts.setEnabled', {
                              instructions: item().instructions,
                              enabled,
                            })
                          )
                        }
                        children={false}
                      />
                    </Show>
                  </span>
                </SettingsRow>
              )}
            </For>
          )}
        </Show>
      </SettingsSection>
      <Show when={prompts.value()}>
        {(shown) => (
          <For each={FILE_ROWS}>
            {(row) => {
              const now = () => shown().files[row.files]
              const switches = () =>
                now()?.switches as Readonly<Record<string, boolean>> | undefined
              return (
                <SettingsSection
                  title={row.title}
                  help={row.help}
                  data-roam-prompt-files={row.files}
                  action={
                    <Show when={now()?.override}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Reset ${row.title}`}
                        onClick={() =>
                          void act(() =>
                            props.roam.call('prompts.clearFiles', { files: row.files })
                          )
                        }
                      >
                        Reset
                      </Button>
                    </Show>
                  }
                >
                  <For each={row.switches}>
                    {(one) => (
                      <SettingsRow label={one.label} description={one.help}>
                        <Switch
                          checked={switches()?.[one.key] ?? false}
                          aria-label={one.label}
                          onChange={(on: boolean) =>
                            void act(() =>
                              props.roam.call('prompts.setFiles', {
                                files: row.files,
                                switches: { [one.key]: on },
                              })
                            )
                          }
                          children={false}
                        />
                      </SettingsRow>
                    )}
                  </For>
                </SettingsSection>
              )
            }}
          </For>
        )}
      </Show>
      <Show when={adding()}>
        <InstructionsDialog roam={props.roam} onClose={() => setAdding(false)} />
      </Show>
      <Show when={opened()}>
        {(instructions) => (
          <InstructionsDialog
            roam={props.roam}
            instructions={instructions()}
            onClose={() => setOpened(undefined)}
          />
        )}
      </Show>
      <AlertDialog
        open={removing() !== undefined}
        onOpenChange={(isOpen) => !isOpen && setRemoving(undefined)}
      >
        <Show when={removing()}>
          {(item) => (
            <AlertDialogContent data-roam-remove-instructions="">
              <AlertDialogHeader>
                <AlertDialogTitle>{`Remove ${item().name}?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Agents here stop getting this text from their next answer on.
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
                    const { instructions, name } = item()
                    setRemoving(undefined)
                    void act(
                      () => props.roam.call('prompts.removeInstructions', { instructions }),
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
