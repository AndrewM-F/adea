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
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
} from '@codemirror/commands'
import {
  HighlightStyle,
  LanguageDescription,
  bracketMatching,
  foldGutter,
  foldKeymap,
  foldService,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import {
  Annotation,
  Compartment,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSet,
  type Extension,
  type Text,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  drawSelection,
  gutter,
  highlightActiveLine,
  keymap,
  lineNumbers,
  type DecorationSet,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

import { EDITOR_LANGUAGES } from './editor-languages'
import { fieldName, parameterName } from './editor-role-tags'
import { diffLineChanges, type LineChangeKind } from './git-gutter'

export type MirrorOptions = Readonly<{
  parent: HTMLElement
  initialText: string
  editable: boolean
  /** The text changed; `local` is false when the edit came from another pane. */
  onDocChanged(edited: boolean, local: boolean): void
  onSave(): void
  /** Wrap long lines instead of scrolling sideways. Defaults to off. */
  lineWrapping?: boolean
  /** Line numbers in the gutter. Defaults to on. */
  lineNumbers?: boolean
  /** Tint the line the caret is on. Defaults to on. */
  highlightActiveLine?: boolean
  /** The editor lost focus. */
  onBlur?(): void
  /** Names the file, so reopening it brings back its cursor and scroll position. */
  restoreKey?: string
  /** The file's name or path; picks the grammar. Absent, the text stays plain. */
  filename?: string
  /** Edits typed here (not ones arriving from another pane), for the panes sharing the file. */
  onLocalChanges?(changes: ChangeSet): void
  /** The selection moved, or the text under it changed. */
  onSelect?(anchor: number, head: number): void
  /** The text field's accessible name. */
  label?: string
  /** The id of the text that describes the field, such as how to leave it. */
  describedBy?: string
}>

export type MirrorHandle = Readonly<{
  getText(): string
  setEditable(editable: boolean): void
  setLineWrapping(wrapping: boolean): void
  setLineNumbers(shown: boolean): void
  setHighlightActiveLine(highlighted: boolean): void
  /** Puts the cursor at a 1-based line and column and scrolls it to the middle. */
  revealLine(line: number, column: number): void
  /** The file's text in the git index, for the change gutter; undefined clears it. */
  setGitBase(text: string | undefined): void
  /** Applies edits made in another pane showing the same file; they stay out of this undo. */
  applyRemoteChanges(changes: ChangeSet): void
  /** Shows where others are in this text; each call replaces the last. */
  setPeerCursors(cursors: readonly PeerCursor[]): void
  /** Shows the file's new text in place: the cursor, scroll and focus stay, and undo brings back
   *  what was there. Not sent to other panes. */
  setText(text: string): void
  destroy(): void
}>

/** Marks a transaction that came from another pane, so it is not sent back. */
const fromPeer = Annotation.define<boolean>()

export type PeerCursor = Readonly<{
  kind: 'person' | 'agent'
  name?: string
  anchor: number
  head: number
}>

/** A caret with its person's name above it. */
class PeerCaret extends WidgetType {
  constructor(
    readonly kind: PeerCursor['kind'],
    readonly name: string
  ) {
    super()
  }
  override eq(other: PeerCaret): boolean {
    return other.kind === this.kind && other.name === this.name
  }
  override toDOM(): HTMLElement {
    const caret = document.createElement('span')
    caret.className = `cm-peer-caret cm-peer-caret--${this.kind}`
    // Word joiners keep the line's height and give the caret no width.
    const name = document.createElement('span')
    name.className = 'cm-peer-name'
    name.textContent = this.name
    caret.append('\u2060', name, '\u2060')
    return caret
  }
  override ignoreEvent(): boolean {
    return true
  }
}

const setPeerCursorsEffect = StateEffect.define<readonly PeerCursor[]>()

const peerCursors = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes)
    const { length } = transaction.state.doc
    const at = (position: number) => Math.min(Math.max(0, position), length)
    for (const effect of transaction.effects) {
      if (!effect.is(setPeerCursorsEffect)) continue
      next = Decoration.set(
        effect.value.flatMap(({ kind, name, anchor, head }) => {
          const from = at(Math.min(anchor, head))
          const to = at(Math.max(anchor, head))
          const label = name ?? (kind === 'agent' ? 'Agent' : 'Someone')
          return [
            Decoration.widget({ widget: new PeerCaret(kind, label), side: 1 }).range(at(head)),
            ...(from < to
              ? [Decoration.mark({ class: `cm-peer-selection--${kind}` }).range(from, to)]
              : []),
          ]
        }),
        true
      )
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** Where each recently closed file's cursor and scroll stood, newest last (Zed restores both). */
const positions = new Map<string, Readonly<{ anchor: number; head: number; scrollTop: number }>>()
const POSITIONS_KEPT = 200

/**
 * The indentation a file already uses, from its first lines: a tab, or the most common step
 * between space-indented lines. Undefined when the file gives no sign, so the default stays.
 */
export function detectIndentUnit(text: string, sampleLines = 1000): string | undefined {
  let tabbed = 0
  let spaced = 0
  let previous = 0
  const steps = new Map<number, number>()
  let start = 0
  for (let line = 0; line < sampleLines && start <= text.length; line += 1) {
    const end = text.indexOf('\n', start)
    const content = text.slice(start, end === -1 ? text.length : end)
    start = end === -1 ? text.length + 1 : end + 1
    if (content.trim() === '') continue
    if (content.startsWith('\t')) {
      tabbed += 1
      continue
    }
    const spaces = content.length - content.trimStart().length
    if (spaces > 0) spaced += 1
    const step = spaces - previous
    if (step >= 2 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1)
    previous = spaces
  }
  if (tabbed > spaced && tabbed > 0) return '\t'
  let best: number | undefined
  for (const [step, count] of steps)
    if (
      best === undefined ||
      count > steps.get(best)! ||
      (count === steps.get(best) && step < best)
    )
      best = step
  return best === undefined ? undefined : ' '.repeat(best)
}

/**
 * Indentation folding, as Zed folds: a line folds over the lines after it that are indented
 * deeper, up to the last of them (blank lines inside count, trailing blank lines do not).
 */
export function indentFoldRange(
  doc: Text,
  lineFrom: number,
  tabSize = 4
): { from: number; to: number } | null {
  const line = doc.lineAt(lineFrom)
  const base = indentWidth(line.text, tabSize)
  if (base === undefined) return null
  let last = line.number
  for (let number = line.number + 1; number <= doc.lines; number += 1) {
    const width = indentWidth(doc.line(number).text, tabSize)
    if (width === undefined) continue
    if (width <= base) break
    last = number
  }
  if (last === line.number) return null
  return { from: line.to, to: doc.line(last).to }
}

/** Leading whitespace width, or undefined for a blank line. */
function indentWidth(text: string, tabSize: number): number | undefined {
  let width = 0
  for (const char of text) {
    if (char === ' ') width += 1
    else if (char === '\t') width += tabSize - (width % tabSize)
    else return width
  }
  return undefined
}

const indentFolding = foldService.of((state, lineStart) =>
  indentFoldRange(state.doc, lineStart, state.tabSize)
)

const wrapCompartment = new Compartment()
const fontCompartment = new Compartment()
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
  '& .cm-git-gutter .cm-gutterElement': { width: '3px', padding: '0', position: 'relative' },
  '& .cm-git-change': { position: 'absolute', inset: '0', display: 'block' },
  '& .cm-git-change--added': { backgroundColor: 'var(--success)' },
  '& .cm-git-change--modified': { backgroundColor: 'var(--warning)' },
  '& .cm-git-change--deleted': {
    inset: 'auto 0 -2px 0',
    height: '4px',
    backgroundColor: 'var(--destructive)',
  },
  // The catalogue holds each syntax colour to 4.5:1 on the bare canvas and no more, so a line or a
  // match is marked by its edge: any fill under the text takes comments and matches below that.
  '& .cm-activeLine': {
    backgroundColor: 'transparent',
    boxShadow:
      'inset 0 1px var(--editor-border, var(--border)), inset 0 -1px var(--editor-border, var(--border))',
  },
  '& .cm-selectionMatch, & .cm-searchMatch': {
    backgroundColor: 'transparent',
    outlineWidth: '1px',
    outlineStyle: 'solid',
    outlineColor: 'var(--editor-search-match)',
  },
  '& .cm-searchMatch-selected': { backgroundColor: 'transparent', outlineWidth: '2px' },
  '& .cm-peer-caret': {
    position: 'relative',
    borderInlineStart: '2px solid var(--primary)',
    marginInline: '-1px',
  },
  '& .cm-peer-caret--agent': { borderColor: 'var(--info)' },
  '& .cm-peer-name': {
    position: 'absolute',
    insetInlineStart: '-2px',
    bottom: '100%',
    maxWidth: '10rem',
    overflow: 'hidden',
    padding: '0 0.25rem',
    borderRadius: '0.2rem',
    backgroundColor: 'var(--primary)',
    color: 'var(--primary-foreground)',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.6875rem',
    lineHeight: '1.4',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
    zIndex: '1',
  },
  // The first line has no room above it.
  '& .cm-line:first-child .cm-peer-name': { top: '100%', bottom: 'auto' },
  '& .cm-peer-caret--agent .cm-peer-name': {
    backgroundColor: 'var(--info)',
    color: 'var(--info-foreground)',
  },
  '& .cm-peer-selection--person': {
    backgroundColor: 'color-mix(in srgb, var(--primary) 20%, transparent)',
  },
  '& .cm-peer-selection--agent': {
    backgroundColor: 'color-mix(in srgb, var(--info) 20%, transparent)',
  },
  '& .cm-panels': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
  },
  '& .cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '& .cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  // The base theme lays a light grey gradient over the colour, at rest and pressed.
  '& .cm-button, & .cm-button:active': {
    backgroundImage: 'none',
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
  '& .cm-textfield::placeholder': { color: 'var(--muted-foreground)', opacity: '1' },
} satisfies Record<string, unknown>

const editorChromeTheme = EditorView.theme(EDITOR_CHROME_SPEC)
/**
 * Switched on or off to lay the lines out again: CodeMirror measures its text for a new theme and
 * redraws the gutters for a new padding. The bottom one (4px by default) shows nowhere.
 */
const relayoutTheme = EditorView.theme({ '.cm-content': { paddingBottom: '5px' } })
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

class ChangeMarker extends GutterMarker {
  constructor(readonly kind: LineChangeKind) {
    super()
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof ChangeMarker && other.kind === this.kind
  }
  override toDOM(): Node {
    const element = document.createElement('span')
    element.className = `cm-git-change cm-git-change--${this.kind}`
    return element
  }
}

const changeMarkers: Record<LineChangeKind, ChangeMarker> = {
  added: new ChangeMarker('added'),
  modified: new ChangeMarker('modified'),
  deleted: new ChangeMarker('deleted'),
}

const setGitBaseEffect = StateEffect.define<readonly string[] | undefined>()

type GitGutterState = Readonly<{
  base: readonly string[] | undefined
  markers: RangeSet<GutterMarker>
}>

function gitMarkers(base: readonly string[] | undefined, doc: Text): RangeSet<GutterMarker> {
  if (!base) return RangeSet.empty
  const lines = doc.toJSON()
  const changes = diffLineChanges(base, lines)
  const markers = new RangeSetBuilder<GutterMarker>()
  let line = 0
  let offset = 0
  // Changes are ordered by line, so one forward pass over the lines finds every offset without
  // walking the document tree again for each marker.
  for (const change of changes) {
    while (line < change.line) {
      offset += lines[line]!.length + 1
      line += 1
    }
    markers.add(offset, offset, changeMarkers[change.kind])
  }
  return markers.finish()
}

const gitGutterField = StateField.define<GitGutterState>({
  create: () => ({ base: undefined, markers: RangeSet.empty }),
  update(value, transaction) {
    let base = value.base
    for (const effect of transaction.effects) if (effect.is(setGitBaseEffect)) base = effect.value
    if (base === value.base && !transaction.docChanged) return value
    return { base, markers: gitMarkers(base, transaction.state.doc) }
  },
})

/** Lines added, changed or removed since the index, beside the line numbers (Zed). */
const gitGutter = [
  gitGutterField,
  gutter({
    class: 'cm-git-gutter',
    markers: (view) => view.state.field(gitGutterField).markers,
  }),
]

export function createMirror(options: MirrorOptions): MirrorHandle {
  const markEdited = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return
    const local = update.transactions.filter(
      (transaction) => transaction.docChanged && !transaction.annotation(fromPeer)
    )
    options.onDocChanged(true, local.length > 0)
    for (const transaction of local) options.onLocalChanges?.(transaction.changes)
  })
  const reportSelection = EditorView.updateListener.of((update) => {
    if (!update.selectionSet && !update.docChanged) return
    const { anchor, head } = update.state.selection.main
    options.onSelect?.(anchor, head)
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
  const unit = detectIndentUnit(options.initialText)
  const state = EditorState.create({
    doc: options.initialText,
    extensions: [
      // Lines break at LF only: the document model keeps CRLF in its ledger and
      // a bare CR is content, which CodeMirror's default splitting would turn
      // into a new line and save as LF.
      EditorState.lineSeparator.of('\n'),
      editorChromeTheme,
      editorSyntaxHighlighting,
      gitGutter,
      lineNumbersCompartment.of(options.lineNumbers === false ? [] : lineNumbers()),
      indentFolding,
      foldGutter(),
      ...(unit
        ? [indentUnit.of(unit), EditorState.tabSize.of(unit === '\t' ? 4 : unit.length)]
        : []),
      activeLineCompartment.of(options.highlightActiveLine === false ? [] : highlightActiveLine()),
      highlightSelectionMatches(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      history(),
      languageCompartment.of([]),
      editableCompartment.of(EditorView.editable.of(options.editable)),
      wrapCompartment.of(options.lineWrapping ? EditorView.lineWrapping : []),
      fontCompartment.of([]),
      reportBlur,
      saveKeymap,
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      markEdited,
      reportSelection,
      peerCursors,
      options.label ? EditorView.contentAttributes.of({ 'aria-label': options.label }) : [],
      options.describedBy
        ? EditorView.contentAttributes.of({ 'aria-describedby': options.describedBy })
        : [],
    ],
  })
  const view = new EditorView({ state, parent: options.parent })
  // Hover focus (Settings > Input) hands the keys to the editor when the pointer reaches its pane.
  view.contentDOM.setAttribute('data-pane-focus-target', '')
  // CodeMirror does not notice a new Code font: the line numbers, caret and selection kept the old
  // line height. Appearance writes the font on the document root.
  const fontOf = () => {
    const { fontFamily, fontSize } = getComputedStyle(view.contentDOM)
    return `${fontSize} ${fontFamily}`
  }
  let font = fontOf()
  let relaid = false
  const fontObserver = new MutationObserver(() => {
    const next = fontOf()
    if (next === font) return
    font = next
    relaid = !relaid
    view.dispatch({ effects: fontCompartment.reconfigure(relaid ? relayoutTheme : []) })
  })
  fontObserver.observe(view.dom.ownerDocument.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'data-font-settings', 'data-code-font'],
  })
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
  const saved = options.restoreKey === undefined ? undefined : positions.get(options.restoreKey)
  if (saved && saved.anchor <= view.state.doc.length && saved.head <= view.state.doc.length) {
    view.dispatch({ selection: { anchor: saved.anchor, head: saved.head } })
    // The scroll height exists once CodeMirror has measured the document.
    view.requestMeasure({
      read: () => undefined,
      write: () => {
        view.scrollDOM.scrollTop = saved.scrollTop
      },
    })
  }
  const remember = () => {
    if (options.restoreKey === undefined) return
    const { anchor, head } = view.state.selection.main
    positions.delete(options.restoreKey)
    positions.set(options.restoreKey, { anchor, head, scrollTop: view.scrollDOM.scrollTop })
    if (positions.size > POSITIONS_KEPT) positions.delete(positions.keys().next().value!)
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
    revealLine: (line: number, column: number) => {
      const target = revealOffset(view.state.doc, line, column)
      view.dispatch({
        selection: { anchor: target },
        effects: EditorView.scrollIntoView(target, { y: 'center' }),
      })
      view.focus()
    },
    setGitBase: (text: string | undefined) => {
      view.dispatch({ effects: setGitBaseEffect.of(text?.split('\n')) })
    },
    applyRemoteChanges: (changes: ChangeSet) => {
      view.dispatch({
        changes,
        annotations: [fromPeer.of(true), Transaction.addToHistory.of(false)],
      })
    },
    setText: (text: string) => {
      const current = view.state.doc.toString()
      if (current === text) return
      let from = 0
      while (from < current.length && current[from] === text[from]) from += 1
      let end = 0
      const most = Math.min(current.length, text.length) - from
      while (end < most && current[current.length - 1 - end] === text[text.length - 1 - end])
        end += 1
      view.dispatch({
        changes: { from, to: current.length - end, insert: text.slice(from, text.length - end) },
        annotations: [fromPeer.of(true), isolateHistory.of('full')],
      })
    },
    setPeerCursors: (cursors: readonly PeerCursor[]) => {
      view.dispatch({ effects: setPeerCursorsEffect.of(cursors) })
    },
    destroy: () => {
      destroyed = true
      fontObserver.disconnect()
      remember()
      view.destroy()
    },
  }
}

/** The document offset of a 1-based line and column, clamped into the document. */
function revealOffset(
  doc: Readonly<{ lines: number; line(n: number): { from: number; length: number } }>,
  line: number,
  column: number
): number {
  const lineInfo = doc.line(Math.min(Math.max(1, Math.trunc(line)), doc.lines))
  return lineInfo.from + Math.min(Math.max(0, Math.trunc(column) - 1), lineInfo.length)
}
