/*
 * CodeMirror 6 lifecycle (#399). This module is the only place in the
 * package that touches the @codemirror family; it is reached through a
 * dynamic import from `code-editor.tsx` so the editor rides its own lazy
 * chunk and Chat/Virtual graphs never pull a renderer chunk. The grammar for
 * the open file is matched by name from `editor-languages.ts` and loaded on
 * demand into the language compartment, so each language rides its own chunk
 * and a file opens (as plain text) before its grammar arrives.
 *
 * Theming: the surface follows the active theme instead of CodeMirror's
 * light-only defaults. The theme provider writes the catalogue's `--editor-*`
 * syntax ramp and the semantic roles onto `<html>` for whichever theme
 * (light, dark, accent) is active, so every colour below is a `var()` —
 * the editor re-colours on a theme switch with no reconfiguration, and the
 * catalogue's 4.5:1 syntax floor holds in both appearances.
 *
 * Code can follow its own theme (Settings > Appearance > Code). A pinned code
 * theme also writes the canvas its ramp was measured on, `--editor-background`
 * and friends; unpinned, those are absent and every canvas role falls back to
 * the interface's, so the editor stays on the UI theme by default.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  HighlightStyle,
  LanguageDescription,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

import { EDITOR_LANGUAGES } from './editor-languages'
import { fieldName, parameterName } from './editor-role-tags'

export type MirrorOptions = Readonly<{
  parent: HTMLElement
  initialText: string
  editable: boolean
  onDocChanged(edited: boolean): void
  onSave(): void
  /** Wrap long lines instead of scrolling sideways. Defaults to off. */
  lineWrapping?: boolean
  /** Line numbers in the gutter. Defaults to on. */
  lineNumbers?: boolean
  /** Tint the line the caret is on. Defaults to on. */
  highlightActiveLine?: boolean
  /** The editor lost focus. */
  onBlur?(): void
  /** The file's name or path; picks the grammar. Absent, the text stays plain. */
  filename?: string
}>

export type MirrorHandle = Readonly<{
  getText(): string
  setEditable(editable: boolean): void
  setLineWrapping(wrapping: boolean): void
  setLineNumbers(shown: boolean): void
  setHighlightActiveLine(highlighted: boolean): void
  destroy(): void
}>

const wrapCompartment = new Compartment()
const lineNumbersCompartment = new Compartment()
const activeLineCompartment = new Compartment()
const languageCompartment = new Compartment()
const editableCompartment = new Compartment()

/** One entry of the highlight table: tags plus their token-driven styling. */
type HighlightSpec = Parameters<typeof HighlightStyle.define>[0][number]

/**
 * The syntax palette, as Lezer-tag specs over the theme provider's
 * `--editor-*` ramp (the catalogue's per-theme syntax projection, written to
 * `<html>` on every theme switch — see `themeCssVariables`).
 *
 * Each tag goes to the role VS Code's TypeScript grammar gives the same token,
 * so a theme reads here as it does there: `const`, `function`, modifiers and
 * `=>` are `storage`; object keys are `property`; declared fields are `field`;
 * member reads are `member`; `true`, `null` and `this` are `constant`. A role
 * the provider does not write yet falls back to the role it refines. Exported
 * so the token wiring stays pinned by `tests/editor-mirror.test.ts`.
 */
export const EDITOR_HIGHLIGHT_SPECS: readonly HighlightSpec[] = [
  { tag: t.comment, color: 'var(--editor-comment)' },
  {
    tag: [t.definitionKeyword, t.modifier, t.function(t.punctuation)],
    color: 'var(--editor-storage, var(--editor-keyword))',
  },
  { tag: t.keyword, color: 'var(--editor-keyword)' },
  { tag: t.string, color: 'var(--editor-string)' },
  { tag: t.number, color: 'var(--editor-number)' },
  {
    tag: [t.bool, t.null, t.atom, t.self, t.constant(t.variableName)],
    color: 'var(--editor-constant, var(--editor-number))',
  },
  {
    tag: [
      t.function(t.variableName),
      t.function(t.propertyName),
      t.function(t.definition(t.propertyName)),
    ],
    color: 'var(--editor-function)',
  },
  { tag: parameterName, color: 'var(--editor-parameter, var(--editor-variable))' },
  { tag: t.variableName, color: 'var(--editor-variable)' },
  { tag: fieldName, color: 'var(--editor-field, var(--editor-variable))' },
  { tag: t.definition(t.propertyName), color: 'var(--editor-property, var(--editor-variable))' },
  { tag: t.propertyName, color: 'var(--editor-member, var(--editor-variable))' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--editor-type)' },
  { tag: t.tagName, color: 'var(--editor-tag)' },
  { tag: t.attributeName, color: 'var(--editor-attribute)' },
  { tag: [t.punctuation, t.derefOperator], color: 'var(--editor-punctuation, inherit)' },
  { tag: t.operator, color: 'var(--editor-operator)' },
  { tag: t.heading, color: 'var(--editor-heading)', fontWeight: 'bold' },
  { tag: t.link, color: 'var(--editor-link)', textDecoration: 'underline' },
  { tag: t.invalid, color: 'var(--destructive)' },
  { tag: t.inserted, color: 'var(--editor-diff-add)' },
  { tag: t.deleted, color: 'var(--editor-diff-delete)' },
]

/** The code canvas: a pinned code theme's, else the interface's. */
export const CODE_BACKGROUND = 'var(--editor-background, var(--background))'
export const CODE_FOREGROUND = 'var(--editor-foreground, var(--foreground))'

/**
 * The editor chrome, as CodeMirror theme specs over the semantic roles.
 * `&`-prefixed selectors match the `&light`/`&dark` base-theme rules at equal
 * specificity and win on mount order, replacing the hardcoded light greys
 * (selection `#d9d9d9`, gutters `#f5f5f5`, active line `#cceeff44`, black
 * caret/cursor) that made the surface render as light in dark themes.
 * Exported so the token wiring stays pinned by `tests/editor-mirror.test.ts`.
 */
export const EDITOR_CHROME_SPEC = {
  '&': {
    height: '100%',
    backgroundColor: CODE_BACKGROUND,
    color: CODE_FOREGROUND,
  },
  '.cm-scroller': { overflow: 'auto' },
  '& .cm-content': { caretColor: CODE_FOREGROUND },
  '& .cm-cursor, & .cm-dropCursor': { borderLeftColor: CODE_FOREGROUND },
  '& .cm-selectionBackground': { backgroundColor: 'var(--secondary)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--primary-subtle)',
  },
  '& .cm-gutters': {
    backgroundColor: CODE_BACKGROUND,
    color: 'var(--editor-muted-foreground, var(--muted-foreground))',
    borderColor: 'var(--editor-border, var(--border))',
  },
  '& .cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--muted) 55%, transparent)',
  },
  '& .cm-selectionMatch': { backgroundColor: 'var(--editor-search-match)' },
  '& .cm-panels': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
  },
  '& .cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '& .cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '& .cm-button': {
    backgroundColor: 'var(--secondary)',
    color: 'var(--secondary-foreground)',
    border: '1px solid var(--border)',
    borderRadius: '0.35rem',
  },
  '& .cm-textfield': {
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    border: '1px solid var(--border)',
    borderRadius: '0.35rem',
  },
} satisfies Record<string, unknown>

const editorChromeTheme = EditorView.theme(EDITOR_CHROME_SPEC)
const editorSyntaxHighlighting = syntaxHighlighting(
  HighlightStyle.define(EDITOR_HIGHLIGHT_SPECS),
  // Still a fallback: a later language compartment can override per grammar.
  { fallback: true }
)

/**
 * The grammar for a file name, loaded, or `undefined` when none matches.
 */
export async function loadLanguageFor(filename: string): Promise<Extension | undefined> {
  const base = filename.split(/[\\/]/).pop() ?? filename
  const description = LanguageDescription.matchFilename(EDITOR_LANGUAGES, base)
  return description ? description.load() : undefined
}

export function createMirror(options: MirrorOptions): MirrorHandle {
  const markEdited = EditorView.updateListener.of((update) => {
    if (update.docChanged) options.onDocChanged(true)
  })
  const reportBlur = EditorView.domEventHandlers({
    blur: () => {
      options.onBlur?.()
    },
  })
  const saveKeymap = keymap.of([
    {
      key: 'Mod-s',
      preventDefault: true,
      run: () => {
        options.onSave()
        return true
      },
    },
  ])
  const state = EditorState.create({
    doc: options.initialText,
    extensions: [
      editorChromeTheme,
      editorSyntaxHighlighting,
      lineNumbersCompartment.of(options.lineNumbers === false ? [] : lineNumbers()),
      activeLineCompartment.of(options.highlightActiveLine === false ? [] : highlightActiveLine()),
      highlightSelectionMatches(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      history(),
      languageCompartment.of([]),
      editableCompartment.of(EditorView.editable.of(options.editable)),
      wrapCompartment.of(options.lineWrapping ? EditorView.lineWrapping : []),
      reportBlur,
      saveKeymap,
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      markEdited,
    ],
  })
  const view = new EditorView({ state, parent: options.parent })
  let destroyed = false
  if (options.filename) {
    // A grammar that fails to load leaves the file readable as plain text.
    void loadLanguageFor(options.filename).then(
      (language) => {
        if (language && !destroyed)
          view.dispatch({ effects: languageCompartment.reconfigure(language) })
      },
      () => undefined
    )
  }
  return {
    getText: () => view.state.doc.toString(),
    setEditable: (editable: boolean) => {
      view.dispatch({
        effects: editableCompartment.reconfigure(EditorView.editable.of(editable)),
      })
    },
    setLineWrapping: (wrapping: boolean) => {
      view.dispatch({
        effects: wrapCompartment.reconfigure(wrapping ? EditorView.lineWrapping : []),
      })
    },
    setLineNumbers: (shown: boolean) => {
      view.dispatch({ effects: lineNumbersCompartment.reconfigure(shown ? lineNumbers() : []) })
    },
    setHighlightActiveLine: (highlighted: boolean) => {
      view.dispatch({
        effects: activeLineCompartment.reconfigure(highlighted ? highlightActiveLine() : []),
      })
    },
    destroy: () => {
      destroyed = true
      view.destroy()
    },
  }
}
