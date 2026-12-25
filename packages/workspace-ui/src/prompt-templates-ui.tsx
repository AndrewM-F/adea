import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Suggestion, Suggestions } from '@adea-ai/ui/components/composites/suggestion'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from '@lucide/solid'
import { createSignal, flush, For, onCleanup, Show, type Accessor } from 'solid-js'

import { keyedRows } from './keyed-rows'

import {
  addPromptTemplate,
  cleanPromptTemplate,
  movePromptTemplate,
  PROMPT_TEMPLATE_LIMIT,
  PROMPT_TEMPLATE_TEXT_LIMIT,
  PROMPT_TEMPLATE_TITLE_LIMIT,
  promptTemplates,
  removePromptTemplate,
  subscribePromptTemplates,
  updatePromptTemplate,
  type PromptTemplate,
  type PromptTemplateInput,
} from './prompt-templates'

/** The saved templates as a signal that follows every change, in any window. */
function usePromptTemplates(): Accessor<readonly PromptTemplate[]> {
  const [templates, setTemplates] = createSignal(promptTemplates())
  onCleanup(subscribePromptTemplates(() => setTemplates(promptTemplates())))
  return templates
}

/** Add or edit one template: a title for its chip and the prompt it fills in. */
export function PromptTemplateDialog(props: {
  open: boolean
  /** The template being edited; a new one when absent. */
  template?: PromptTemplate
  onClose: () => void
  onSave: (input: PromptTemplateInput) => void
}) {
  const [title, setTitle] = createSignal(() => props.template?.title ?? '')
  const [prompt, setPrompt] = createSignal(() => props.template?.prompt ?? '')
  const ready = () => cleanPromptTemplate({ title: title(), prompt: prompt() }) !== undefined
  return (
    <ModalDialog
      open={props.open}
      onClose={props.onClose}
      title={props.template ? 'Edit template' : 'New template'}
    >
      <form
        class="grid gap-4"
        data-prompt-template-form=""
        onSubmit={(event) => {
          event.preventDefault()
          // The fields themselves, so a submit in the same tick as the last keystroke saves it.
          const form = new FormData(event.currentTarget)
          const clean = cleanPromptTemplate({
            title: String(form.get('title') ?? ''),
            prompt: String(form.get('prompt') ?? ''),
          })
          if (!clean) return
          props.onSave(clean)
          props.onClose()
        }}
      >
        <div class="flex flex-col gap-2">
          <Label for="prompt-template-title">Title</Label>
          <Input
            id="prompt-template-title"
            name="title"
            required
            autofocus
            maxlength={PROMPT_TEMPLATE_TITLE_LIMIT}
            value={title()}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
        </div>
        <div class="flex flex-col gap-2">
          <Label for="prompt-template-prompt">Prompt</Label>
          <Textarea
            id="prompt-template-prompt"
            name="prompt"
            required
            rows={5}
            maxlength={PROMPT_TEMPLATE_TEXT_LIMIT}
            value={prompt()}
            onInput={(event) => setPrompt(event.currentTarget.value)}
          />
        </div>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button type="submit" disabled={!ready()}>
            Save
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}

/**
 * The prompts under an empty New conversation: the built-in suggestions, then the person's own
 * templates, then Add template. A built-in chip fills in its own text; a template's chip shows its
 * title and fills in its prompt. Text the person wrote stays, with the prompt below it; a prompt an
 * earlier chip filled in is replaced.
 */
export function PromptSuggestions(props: {
  suggestions: readonly string[]
  /** What the composer holds now. */
  draft: string
  /** Called with the composer's new text. */
  onSelect: (text: string) => void
}) {
  const templates = usePromptTemplates()
  const [adding, setAdding] = createSignal(false)
  // A template chip's click runs before the row reports its text: it names the prompt to use.
  let chosenPrompt: string | undefined
  // The last text a chip made, and what the person had written before it.
  let filled: { draft: string; written: string } | undefined
  const fill = (prompt: string) => {
    const draft = props.draft
    const isPrompt =
      props.suggestions.includes(draft) || templates().some((template) => template.prompt === draft)
    const written = draft === filled?.draft ? filled.written : isPrompt ? '' : draft.trimEnd()
    filled = { draft: written ? `${written}\n\n${prompt}` : prompt, written }
    props.onSelect(filled.draft)
  }
  return (
    <>
      <Suggestions
        class="items-center justify-center"
        label="Suggested prompts"
        onSelect={(text) => {
          const prompt = chosenPrompt ?? text
          chosenPrompt = undefined
          fill(prompt)
        }}
      >
        <For each={props.suggestions}>{(text) => <Suggestion text={text} />}</For>
        <For each={templates()}>
          {(template) => (
            <Suggestion
              text={template.title}
              data-prompt-template={template.id}
              onClick={() => {
                chosenPrompt = template.prompt
              }}
            />
          )}
        </For>
        <Show when={templates().length < PROMPT_TEMPLATE_LIMIT}>
          <ActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            tooltip="Add template"
            aria-label="Add template"
            data-prompt-template-add=""
            onClick={() => setAdding(true)}
          >
            <Plus aria-hidden="true" />
          </ActionButton>
        </Show>
      </Suggestions>
      <Show when={adding()}>
        <PromptTemplateDialog
          open
          onClose={() => setAdding(false)}
          onSave={(input) => addPromptTemplate(input)}
        />
      </Show>
    </>
  )
}

const PREVIEW_LIMIT = 90

/** A row's one-line glimpse of a prompt: its whitespace collapsed and cut on a word. */
function promptPreview(prompt: string): string {
  const flat = prompt.replace(/\s+/g, ' ').trim()
  if (flat.length <= PREVIEW_LIMIT) return flat
  const cut = flat.slice(0, PREVIEW_LIMIT - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > PREVIEW_LIMIT / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** Settings › Prompt templates: the person's templates, to add, edit, reorder and delete. */
export function PromptTemplatesSettings() {
  const templates = usePromptTemplates()
  // Rows by id, so saving an edit updates its row and leaves the Edit button it returns focus to.
  const rows = keyedRows(templates, (template) => template.id)
  const [announcement, setAnnouncement] = createSignal('')
  let list: HTMLDivElement | undefined
  const move = (template: PromptTemplate, offset: -1 | 1) => {
    movePromptTemplate(template.id, offset)
    flush()
    const place = templates().findIndex((entry) => entry.id === template.id) + 1
    setAnnouncement(`${template.title} moved to position ${place} of ${templates().length}.`)
  }
  /** The next template's Delete takes focus (the last one's at the end), else Add template. */
  const remove = (template: PromptTemplate) => {
    const index = templates().findIndex((entry) => entry.id === template.id)
    removePromptTemplate(template.id)
    flush()
    const next = templates()[Math.min(index, templates().length - 1)]
    const target = next
      ? `[data-prompt-template-row="${CSS.escape(next.id)}"] [data-prompt-template-delete]`
      : '[data-prompt-template-new]'
    list?.querySelector<HTMLElement>(target)?.focus()
    setAnnouncement(`${template.title} deleted.`)
  }
  // The template being edited, `null` for a new one, `undefined` while the dialog is closed.
  const [editing, setEditing] = createSignal<PromptTemplate | null | undefined>(undefined)
  return (
    <div class="contents" ref={(element) => (list = element)}>
      <SettingsSection
        title="Templates"
        help="Shown beside the suggested prompts in a new conversation. Saved on this computer."
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={templates().length >= PROMPT_TEMPLATE_LIMIT}
            data-prompt-template-new=""
            onClick={() => setEditing(null)}
          >
            <Plus aria-hidden="true" />
            Add template
          </Button>
        }
      >
        <Show
          when={templates().length}
          fallback={<EmptyDescription class="m-4">No templates yet.</EmptyDescription>}
        >
          <For each={rows()}>
            {(row, index) => (
              <SettingsRow
                label={row.item().title}
                description={promptPreview(row.item().prompt)}
                class="wrap-anywhere"
                data-prompt-template-row={row.key}
              >
                <span class="flex items-center gap-1">
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip="Move up"
                    aria-label={`Move ${row.item().title} up`}
                    disabled={index() === 0}
                    onClick={() => move(row.item(), -1)}
                  >
                    <ArrowUp aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip="Move down"
                    aria-label={`Move ${row.item().title} down`}
                    disabled={index() === templates().length - 1}
                    onClick={() => move(row.item(), 1)}
                  >
                    <ArrowDown aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip="Edit"
                    aria-label={`Edit ${row.item().title}`}
                    onClick={() => setEditing(row.item())}
                  >
                    <Pencil aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip="Delete"
                    aria-label={`Delete ${row.item().title}`}
                    data-prompt-template-delete=""
                    onClick={() => remove(row.item())}
                  >
                    <Trash2 aria-hidden="true" />
                  </ActionButton>
                </span>
              </SettingsRow>
            )}
          </For>
        </Show>
      </SettingsSection>
      <Show when={editing() !== undefined}>
        <PromptTemplateDialog
          open
          {...(editing() ? { template: editing()! } : {})}
          onClose={() => setEditing(undefined)}
          onSave={(input) => {
            const template = editing()
            if (template) updatePromptTemplate(template.id, input)
            else addPromptTemplate(input)
          }}
        />
      </Show>
      <p class="sr-only" role="status">
        {announcement()}
      </p>
    </div>
  )
}
