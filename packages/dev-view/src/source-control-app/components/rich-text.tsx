/* Renders the small Markdown tree from model/markdown.ts with Solid text
 * nodes only. Links show their text and keep the address in a tooltip;
 * provider content never becomes HTML or a navigation. */
import { For } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { parseMarkdown, type Block, type Inline } from '../model/markdown'

// A text change produces a fresh tree. Each node's kind is fixed for the lifetime of its row.
function renderInline(inline: Inline): JSX.Element {
  switch (inline.kind) {
    case 'text':
      return inline.text
    case 'code':
      return <code class="dev-scm-md__code">{inline.text}</code>
    case 'strong':
      return <strong>{inline.children.map(renderInline)}</strong>
    case 'em':
      return <em>{inline.children.map(renderInline)}</em>
    case 'strike':
      return <s>{inline.children.map(renderInline)}</s>
    case 'link':
      return (
        <span class="dev-scm-md__link" title={inline.href}>
          {inline.children.map(renderInline)}
        </span>
      )
  }
}

function renderBlock(block: Block): JSX.Element {
  switch (block.kind) {
    case 'heading':
      return (
        <p class="dev-scm-md__heading" role="heading" aria-level={Math.min(6, block.level + 2)}>
          {block.inlines.map(renderInline)}
        </p>
      )
    case 'paragraph':
      return <p class="dev-scm-md__paragraph">{block.inlines.map(renderInline)}</p>
    case 'list': {
      const items = block.items.map((entry) => (
        <li>
          {entry.checked === undefined ? '' : entry.checked ? '☑ ' : '☐ '}
          {entry.inlines.map(renderInline)}
        </li>
      ))
      return block.ordered ? (
        <ol class="dev-scm-md__list dev-scm-md__list--ordered">{items}</ol>
      ) : (
        <ul class="dev-scm-md__list">{items}</ul>
      )
    }
    case 'code':
    case 'table':
      return <pre class="dev-scm-md__pre">{block.text}</pre>
    case 'quote':
      return <blockquote class="dev-scm-md__quote">{block.blocks.map(renderBlock)}</blockquote>
  }
}

export function RichText(props: { text: string }): JSX.Element {
  return (
    <div class="dev-scm-md">
      <For each={parseMarkdown(props.text)}>{renderBlock}</For>
    </div>
  )
}
