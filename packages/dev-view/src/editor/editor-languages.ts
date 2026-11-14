/*
 * The grammars the editor knows, matched by file name and loaded on demand.
 *
 * A curated list rather than `@codemirror/language-data`: that catalogue ships
 * every grammar and a hundred legacy modes as separate chunks, which the client
 * bundle budget would pay for in files and bytes. Each entry here is one lazy
 * chunk that only a file of that kind fetches. A name with no entry opens as
 * plain text in the theme's foreground.
 */
import {
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
  type StreamParser,
} from '@codemirror/language'

import { withRoleTags } from './editor-role-tags'

/**
 * A legacy mode as a language. `@codemirror/legacy-modes` types its parsers
 * against `@codemirror/streamparser`, whose `StreamParser` is the same shape as
 * the one `@codemirror/language` exports but a distinct declaration.
 */
function legacy(parser: unknown): LanguageSupport {
  return new LanguageSupport(StreamLanguage.define(parser as StreamParser<unknown>))
}

export const EDITOR_LANGUAGES: readonly LanguageDescription[] = [
  LanguageDescription.of({
    name: 'TypeScript',
    extensions: ['ts', 'mts', 'cts'],
    load: () =>
      import('@codemirror/lang-javascript').then((m) =>
        withRoleTags(m.javascript({ typescript: true }))
      ),
  }),
  LanguageDescription.of({
    name: 'TSX',
    extensions: ['tsx'],
    load: () =>
      import('@codemirror/lang-javascript').then((m) =>
        withRoleTags(m.javascript({ typescript: true, jsx: true }))
      ),
  }),
  LanguageDescription.of({
    name: 'JavaScript',
    extensions: ['js', 'mjs', 'cjs'],
    load: () => import('@codemirror/lang-javascript').then((m) => withRoleTags(m.javascript())),
  }),
  LanguageDescription.of({
    name: 'JSX',
    extensions: ['jsx'],
    load: () =>
      import('@codemirror/lang-javascript').then((m) => withRoleTags(m.javascript({ jsx: true }))),
  }),
  LanguageDescription.of({
    name: 'JSON',
    extensions: ['json', 'jsonc', 'json5', 'map'],
    filename: /^(\.babelrc|\.oxlintrc|\.prettierrc|bun\.lock)$/,
    load: () => import('@codemirror/lang-json').then((m) => m.json()),
  }),
  LanguageDescription.of({
    name: 'CSS',
    extensions: ['css'],
    load: () => import('@codemirror/lang-css').then((m) => m.css()),
  }),
  LanguageDescription.of({
    name: 'HTML',
    extensions: ['html', 'htm', 'svg', 'xml'],
    load: () => import('@codemirror/lang-html').then((m) => m.html()),
  }),
  LanguageDescription.of({
    name: 'Markdown',
    extensions: ['md', 'mdx', 'markdown'],
    load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  }),
  LanguageDescription.of({
    name: 'Python',
    extensions: ['py', 'pyi'],
    load: () => import('@codemirror/lang-python').then((m) => m.python()),
  }),
  LanguageDescription.of({
    name: 'Rust',
    extensions: ['rs'],
    load: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  }),
  LanguageDescription.of({
    name: 'Go',
    extensions: ['go'],
    load: () => import('@codemirror/lang-go').then((m) => m.go()),
  }),
  LanguageDescription.of({
    name: 'YAML',
    extensions: ['yaml', 'yml'],
    load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  }),
  LanguageDescription.of({
    name: 'Shell',
    extensions: ['sh', 'bash', 'zsh'],
    filename: /^(\.bashrc|\.zshrc|\.profile|\.envrc)$/,
    load: () => import('@codemirror/legacy-modes/mode/shell').then((m) => legacy(m.shell)),
  }),
  LanguageDescription.of({
    name: 'TOML',
    extensions: ['toml'],
    load: () => import('@codemirror/legacy-modes/mode/toml').then((m) => legacy(m.toml)),
  }),
]
