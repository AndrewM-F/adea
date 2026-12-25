/*
 * Pins the editor mirror's theme wiring (app-bugs audit: "CodeMirror editor
 * is always light"). The mirror must colour every syntax role and piece of
 * chrome from the theme provider's `var()` tokens — the `--editor-*` ramp
 * and the semantic roles — so the surface follows the active theme (light,
 * dark, accent) instead of CodeMirror's hardcoded light defaults.
 */
import { describe, expect, test } from 'bun:test'

import { HighlightStyle, ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { highlightTree, tagHighlighter } from '@lezer/highlight'

import {
  CODE_BACKGROUND,
  CODE_FOREGROUND,
  EDITOR_CHROME_SPEC,
  EDITOR_HIGHLIGHT_SPECS,
  loadLanguageFor,
} from '../src/editor/editor-mirror'

/** Every syntax colour role the theme provider projects for the editor;
 *  `search-match` is consumed by the chrome (selection match) instead. */
const EDITOR_ROLE_TOKENS = [
  'keyword',
  'storage',
  'string',
  'number',
  'comment',
  'function',
  'variable',
  'parameter',
  'property',
  'field',
  'member',
  'type',
  'tag',
  'attribute',
  'operator',
  'heading',
  'link',
  'constant',
  'punctuation',
  'diff-add',
  'diff-delete',
] as const

/** Every string leaf in a spec object (colours, borders, layout values). */
function stringLeaves(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (Array.isArray(node)) return node.flatMap(stringLeaves)
  if (typeof node === 'object' && node !== null) return Object.values(node).flatMap(stringLeaves)
  return []
}

describe('editor mirror theme wiring', () => {
  test('every highlight spec colours from a theme token, never a literal', () => {
    expect(EDITOR_HIGHLIGHT_SPECS.length).toBeGreaterThan(0)
    for (const spec of EDITOR_HIGHLIGHT_SPECS) {
      // A role newer than the provider may fall back to the role it refines.
      expect(spec.color).toMatch(/^var\(--[a-z-]+(, (var\(--[a-z-]+\)|inherit))?\)$/)
    }
  })

  test('the published editor ramp is consumed role for role', () => {
    const colours = new Set(EDITOR_HIGHLIGHT_SPECS.map((spec) => spec.color))
    for (const role of EDITOR_ROLE_TOKENS) {
      const token = `var(--editor-${role}`
      expect(
        [...colours].some((colour) => colour?.startsWith(token)),
        role
      ).toBe(true)
    }
  })

  test('chrome carries no colour literals', () => {
    for (const value of stringLeaves(EDITOR_CHROME_SPEC)) {
      expect(value.startsWith('#')).toBe(false)
      expect(value.startsWith('rgb')).toBe(false)
      expect(value.startsWith('oklch')).toBe(false)
    }
  })

  test('the chrome consumes the search-match role for selection matches', () => {
    expect(stringLeaves(EDITOR_CHROME_SPEC)).toContain('var(--editor-search-match)')
  })

  test('the active line and matches put no fill under the text', () => {
    for (const key of [
      '& .cm-activeLine',
      '& .cm-selectionMatch, & .cm-searchMatch',
      '& .cm-searchMatch-selected',
    ] as const)
      expect(EDITOR_CHROME_SPEC[key].backgroundColor).toBe('transparent')
  })

  test('the find panel’s buttons drop the base theme’s light gradient', () => {
    expect(EDITOR_CHROME_SPEC['& .cm-button, & .cm-button:active'].backgroundImage).toBe('none')
    expect(EDITOR_CHROME_SPEC['& .cm-textfield::placeholder'].color).toBe('var(--muted-foreground)')
  })

  test('the chrome covers the light-only base-theme surfaces', () => {
    const keys = Object.keys(EDITOR_CHROME_SPEC)
    // The base theme paints these with hardcoded light greys through
    // &light/&dark-qualified rules; each needs a `&`-prefixed override.
    for (const key of [
      '&',
      '& .cm-content',
      '& .cm-cursor, & .cm-dropCursor',
      '& .cm-selectionBackground',
      '& .cm-gutters',
      '& .cm-activeLine',
    ]) {
      expect(keys).toContain(key)
    }
  })
})

describe('editor mirror code theme', () => {
  test('the canvas follows a pinned code theme and falls back to the interface', () => {
    expect(CODE_BACKGROUND).toBe('var(--editor-background, var(--background))')
    expect(CODE_FOREGROUND).toBe('var(--editor-foreground, var(--foreground))')
    expect(EDITOR_CHROME_SPEC['&'].backgroundColor).toBe(CODE_BACKGROUND)
    expect(EDITOR_CHROME_SPEC['&'].color).toBe(CODE_FOREGROUND)
    expect(EDITOR_CHROME_SPEC['& .cm-gutters'].backgroundColor).toBe(CODE_BACKGROUND)
  })
})

describe('editor mirror grammars', () => {
  test('a known file name loads a grammar that tokenizes into the theme ramp', async () => {
    const language = await loadLanguageFor('packages/types/src/pane.ts')
    expect(language).toBeDefined()
    const state = EditorState.create({
      doc: "import type { PaneLeaf } from './pane'\nconst size = 42 // half\n",
      extensions: [language!],
    })
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)
    expect(tree).not.toBeNull()
    const style = HighlightStyle.define(EDITOR_HIGHLIGHT_SPECS)
    const styled = new Set<string>()
    highlightTree(tree!, style, (from, to, classes) => {
      styled.add(`${state.doc.sliceString(from, to)}:${classes}`)
    })
    const tokens = [...styled].map((entry) => entry.split(':')[0])
    for (const token of ['import', 'const', '42', '// half']) expect(tokens).toContain(token)
  })

  test('every listed grammar loads', async () => {
    for (const name of [
      'a.ts',
      'a.tsx',
      'a.js',
      'a.json',
      'a.css',
      'a.html',
      'a.md',
      'a.py',
      'a.rs',
      'a.go',
      'a.yml',
      'a.sh',
      'a.toml',
    ]) {
      expect(await loadLanguageFor(name)).toBeDefined()
    }
  })

  test('a name with no grammar stays plain text', async () => {
    expect(await loadLanguageFor('notes/unknown.zzz')).toBeUndefined()
  })
})

describe('editor mirror roles follow VS Code scopes', () => {
  test('a TypeScript file paints each token in the role VS Code gives it', async () => {
    const language = await loadLanguageFor('a.ts')
    const doc = [
      'const user = { name: 1, ok: true }',
      'class Box { width = 2; area(scale: number) { return this.width * scale } }',
      'function greet(person, { id }) { return person.name(id) ?? null }',
    ].join('\n')
    const state = EditorState.create({ doc, extensions: [language!] })
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!
    // Class names are the specs' colours, so each token reads back as the role it paints.
    const highlighter = tagHighlighter(
      EDITOR_HIGHLIGHT_SPECS.map((spec) => ({ tag: spec.tag, class: spec.color! }))
    )
    const roles = new Map<string, string>()
    highlightTree(tree, highlighter, (from, to, classes) => {
      const text = state.doc.sliceString(from, to)
      if (!roles.has(text)) roles.set(text, /--editor-([a-z-]+)/.exec(classes)?.[1] ?? classes)
    })
    expect(Object.fromEntries(roles)).toMatchObject({
      const: 'storage',
      class: 'storage',
      function: 'storage',
      return: 'keyword',
      user: 'variable',
      name: 'property',
      ok: 'property',
      true: 'constant',
      null: 'constant',
      this: 'constant',
      Box: 'type',
      width: 'field',
      area: 'function',
      scale: 'parameter',
      number: 'type',
      greet: 'function',
      person: 'parameter',
      id: 'parameter',
      '{': 'punctuation',
      '.': 'punctuation',
      '1': 'number',
    })
  })

  test('member reads keep the member role apart from keys', async () => {
    const language = await loadLanguageFor('a.ts')
    const state = EditorState.create({ doc: 'box.width', extensions: [language!] })
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!
    const highlighter = tagHighlighter(
      EDITOR_HIGHLIGHT_SPECS.map((spec) => ({ tag: spec.tag, class: spec.color! }))
    )
    const roles: string[] = []
    highlightTree(tree, highlighter, (from, to, classes) => {
      roles.push(`${state.doc.sliceString(from, to)}=${/--editor-([a-z-]+)/.exec(classes)?.[1]}`)
    })
    expect(roles).toEqual(['box=variable', '.=punctuation', 'width=member'])
  })
})
