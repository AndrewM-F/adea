// The person's own prompt templates, offered beside the built-in suggestions under an empty New
// conversation. They are a device preference kept in `localStorage`, like the composer's send key:
// a template is a personal shortcut, not workspace content, so it never reaches a workspace or
// another member.

import { browserStorage } from '@adea-ai/state/persisted-storage'

import { onAccountStorageCleared } from './account-storage'
import { keepDamagedCopy } from './damaged-copy'

export type PromptTemplate = Readonly<{ id: string; title: string; prompt: string }>

export type PromptTemplateInput = Readonly<{ title: string; prompt: string }>

export const PROMPT_TEMPLATES_STORAGE_KEY = 'adea:prompt-templates:v1'
/** A chip is one line: the title stays short. */
export const PROMPT_TEMPLATE_TITLE_LIMIT = 40
export const PROMPT_TEMPLATE_TEXT_LIMIT = 4000
/** Enough for a row of chips that still fits under the composer. */
export const PROMPT_TEMPLATE_LIMIT = 24

// One shared copy, because the templates reach the page from more than one bundle.
type TemplatesState = {
  value: readonly PromptTemplate[] | undefined
  listeners: Set<() => void>
  /** Whether other windows' changes are followed: from the first read on. */
  following?: boolean
  /** The last change was not saved, so this window's copy is the only one that has it. */
  unsaved?: boolean
}
const STATE_KEY = Symbol.for('adea.workspace-ui.prompt-templates')
const state: TemplatesState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as TemplatesState

onAccountStorageCleared(() => {
  state.value = undefined
  state.unsaved = false
  for (const listener of state.listeners) listener()
})

/** A template's fields trimmed to their limits; `undefined` when either is empty. */
export function cleanPromptTemplate(input: PromptTemplateInput): PromptTemplateInput | undefined {
  const title = input.title.trim().replace(/\s+/g, ' ').slice(0, PROMPT_TEMPLATE_TITLE_LIMIT).trim()
  const prompt = input.prompt.trim().slice(0, PROMPT_TEMPLATE_TEXT_LIMIT)
  return title && prompt ? { title, prompt } : undefined
}

/** Reads a stored list entry by entry, so one bad entry never drops the rest. */
export function normalizePromptTemplates(raw: unknown): readonly PromptTemplate[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const templates: PromptTemplate[] = []
  for (const entry of raw) {
    if (templates.length >= PROMPT_TEMPLATE_LIMIT) break
    if (typeof entry !== 'object' || entry === null) continue
    const { id, title, prompt } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    if (typeof title !== 'string' || typeof prompt !== 'string') continue
    const clean = cleanPromptTemplate({ title, prompt })
    if (!clean) continue
    seen.add(id)
    templates.push(Object.freeze({ id, ...clean }))
  }
  return Object.freeze(templates)
}

function stored(): { templates: readonly PromptTemplate[]; whole: boolean } {
  const raw = browserStorage()?.getItem(PROMPT_TEMPLATES_STORAGE_KEY)
  if (!raw) return { templates: normalizePromptTemplates([]), whole: true }
  try {
    const templates = normalizePromptTemplates(JSON.parse(raw))
    return { templates, whole: JSON.stringify(templates).length === raw.length }
  } catch {
    return { templates: normalizePromptTemplates([]), whole: false }
  }
}

/**
 * Drops the copy in memory when another window saves, also while nothing here shows the templates:
 * the next change here is then made to that window's list and does not overwrite it.
 */
function followOtherWindows(): void {
  if (typeof window === 'undefined' || state.following) return
  state.following = true
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== PROMPT_TEMPLATES_STORAGE_KEY) return
    state.value = undefined
    state.unsaved = false
    for (const listener of state.listeners) listener()
  })
}

/** The saved templates, in the person's order. */
export function promptTemplates(): readonly PromptTemplate[] {
  followOtherWindows()
  if (state.value === undefined) {
    try {
      state.value = stored().templates
    } catch {
      // Storage that does not answer reads as no templates.
      state.value = normalizePromptTemplates([])
    }
  }
  return state.value
}

/** The templates a change builds on: as saved now, since another window may have changed them. */
function latest(): readonly PromptTemplate[] {
  if (state.unsaved) return promptTemplates()
  try {
    state.value = stored().templates
  } catch {
    // Storage that does not answer: what this window last read stands.
  }
  return promptTemplates()
}

function save(templates: readonly PromptTemplate[]): void {
  state.value = Object.freeze([...templates])
  try {
    // A list that does not read whole, or was cut to the limits, is kept beside this one.
    if (!stored().whole) keepDamagedCopy(browserStorage(), PROMPT_TEMPLATES_STORAGE_KEY)
    if (templates.length === 0) browserStorage()?.removeItem(PROMPT_TEMPLATES_STORAGE_KEY)
    else browserStorage()?.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify(templates))
    // A browser that gives no storage saved nothing either.
    state.unsaved = browserStorage() === undefined
  } catch {
    // The change still applies for this session.
    state.unsaved = true
  }
  for (const listener of state.listeners) listener()
}

function newTemplateId(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `template-${random}`
}

/** Saves a new template at the end of the list; `undefined` when it is empty or the list is full. */
export function addPromptTemplate(input: PromptTemplateInput): PromptTemplate | undefined {
  const clean = cleanPromptTemplate(input)
  const current = latest()
  if (!clean || current.length >= PROMPT_TEMPLATE_LIMIT) return undefined
  const template = Object.freeze({ id: newTemplateId(), ...clean })
  save([...current, template])
  return template
}

/** Replaces a template's title and prompt in place; an empty field leaves it unchanged. */
export function updatePromptTemplate(id: string, input: PromptTemplateInput): void {
  const clean = cleanPromptTemplate(input)
  if (!clean) return
  const current = latest()
  if (!current.some((template) => template.id === id)) return
  save(current.map((template) => (template.id === id ? Object.freeze({ id, ...clean }) : template)))
}

export function removePromptTemplate(id: string): void {
  const current = latest()
  if (!current.some((template) => template.id === id)) return
  save(current.filter((template) => template.id !== id))
}

/** Moves a template one place up (-1) or down (1); the ends stay put. */
export function movePromptTemplate(id: string, offset: -1 | 1): void {
  const current = [...latest()]
  const from = current.findIndex((template) => template.id === id)
  const to = from + offset
  if (from < 0 || to < 0 || to >= current.length) return
  const [moved] = current.splice(from, 1)
  current.splice(to, 0, moved!)
  save(current)
}

/** Calls `listener` after the templates change, here or in another window; returns the way to stop. */
export function subscribePromptTemplates(listener: () => void): () => void {
  followOtherWindows()
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}
