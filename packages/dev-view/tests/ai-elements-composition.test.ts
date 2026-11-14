/*
 * Static composition check for the AI Elements matrix
 * (docs/evidence/ai-elements-coverage.md, #1383).
 *
 * The shared-UI lint guard forbids local control drift; this proves the other
 * half: each lead and Agent view surface named in the matrix imports the
 * canonical `@adea-ai/ui` component from its shared module, renders it, and
 * does not shadow it with a local definition of the same name. It reads
 * import specifiers and JSX usage, never line numbers, so moving code inside a
 * consumer keeps it green while dropping the shared component turns it red.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

type Composition = Readonly<{
  /** The pattern name exactly as the matrix's Pattern column spells it. */
  pattern: string
  /** Consumer file, relative to `packages/dev-view/src`. */
  consumer: string
  /** The `@adea-ai/ui` module the component must be imported from. */
  module: string
  /** The shared names the consumer must import and render. */
  components: readonly string[]
  /** Set for a helper the consumer calls rather than renders as JSX. */
  called?: true
}>

const AGENT_VIEW_COMPOSITIONS: readonly Composition[] = [
  {
    pattern: 'Chat',
    consumer: 'chat/chat-view.tsx',
    module: '@adea-ai/ui/components/composites/chat',
    components: ['Chat'],
  },
  {
    pattern: 'Message',
    consumer: 'chat/chat-transcript.tsx',
    module: '@adea-ai/ui/components/ui/message',
    components: ['Message', 'MessageText'],
  },
  {
    pattern: 'Prompt Input',
    consumer: 'chat/chat-composer.tsx',
    module: '@adea-ai/ui/components/conversation/atomic',
    components: ['AtomicChatComposer'],
  },
  {
    pattern: 'Suggestion',
    consumer: 'chat/chat-view.tsx',
    module: '@adea-ai/ui/components/composites/suggestion',
    components: ['Suggestions', 'Suggestion'],
  },
  {
    pattern: 'Chain of Thought',
    consumer: 'chat/chat-transcript.tsx',
    module: '@adea-ai/ui/components/composites/chain-of-thought',
    components: ['ChainOfThought'],
  },
  {
    pattern: 'Reasoning',
    consumer: 'chat/chat-transcript.tsx',
    module: '@adea-ai/ui/components/composites/reasoning',
    components: ['Reasoning'],
  },
  {
    pattern: 'Tool',
    consumer: 'chat/chat-calls.tsx',
    module: '@adea-ai/ui/components/composites/tool',
    components: ['Tool'],
  },
  {
    pattern: 'Subagent',
    consumer: 'chat/chat-calls.tsx',
    module: '@adea-ai/ui/components/composites/subagent',
    components: ['Subagent'],
  },
  {
    pattern: 'Task',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/task',
    components: ['TaskItemList', 'TaskItemRow'],
  },
  {
    pattern: 'Plan',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/plan',
    components: ['Plan'],
  },
  {
    pattern: 'Queue',
    consumer: 'chat/chat-follow-ups.tsx',
    module: '@adea-ai/ui/components/composites/queue',
    components: ['QueueFollowUps'],
  },
  {
    pattern: 'Terminal',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/terminal',
    components: ['Terminal'],
  },
  {
    pattern: 'Stack Trace',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/stack-trace',
    components: ['StackTrace'],
  },
  {
    pattern: 'Test Results',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/test-results',
    components: ['TestResults'],
  },
  {
    pattern: 'File Tree',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/file-tree',
    components: ['FileTree'],
  },
  {
    pattern: 'Sources',
    consumer: 'chat/chat-transcript.tsx',
    module: '@adea-ai/ui/components/composites/sources',
    components: ['Sources'],
  },
  {
    pattern: 'Inline Citation',
    consumer: 'chat/chat-transcript.tsx',
    module: '@adea-ai/ui/components/composites/inline-citation',
    components: ['messageCitations'],
    called: true,
  },
  {
    pattern: 'Confirmation',
    consumer: 'chat/chat-approval.tsx',
    module: '@adea-ai/ui/components/composites/confirmation',
    components: ['Confirmation'],
  },
  {
    pattern: 'Checkpoint',
    consumer: 'chat/chat-results.tsx',
    module: '@adea-ai/ui/components/composites/checkpoint',
    components: ['Checkpoint'],
  },
  {
    pattern: 'Context',
    consumer: 'chat/chat-usage.tsx',
    module: '@adea-ai/ui/components/composites/context',
    components: ['Context'],
  },
  {
    pattern: 'Model Selector',
    consumer: 'chat/chat-composer.tsx',
    module: '@adea-ai/ui/components/composites/model-selector',
    components: ['ModelSelector'],
  },
]

/** The lead's own transcript surface, outside the matrix but drawn with the same Chat. */
const LEAD_COMPOSITIONS: readonly Composition[] = [
  {
    pattern: 'Lead transcript',
    consumer: 'chat/lead-turn-transcript.tsx',
    module: '@adea-ai/ui/components/composites/chat',
    components: ['Chat', 'ChatEmpty'],
  },
]

const SOURCE_ROOT = fileURLToPath(new URL('../src/', import.meta.url))
const MATRIX_PATH = fileURLToPath(
  new URL('../../../docs/evidence/ai-elements-coverage.md', import.meta.url)
)

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** Named bindings of every `import { … } from '<module>'`, aliases resolved to local names. */
function importedBindings(source: string, module: string): Map<string, string> {
  const bindings = new Map<string, string>()
  const pattern = new RegExp(
    String.raw`import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]${escape(module)}['"]`,
    'g'
  )
  for (const match of source.matchAll(pattern)) {
    for (const raw of (match[1] ?? '').split(',')) {
      const entry = raw.trim()
      if (!entry || entry.startsWith('type ')) continue
      const [imported = '', local = imported] = entry.split(/\s+as\s+/).map((part) => part.trim())
      bindings.set(imported, local)
    }
  }
  return bindings
}

function rendersJsx(source: string, local: string): boolean {
  return new RegExp(String.raw`<${escape(local)}(?=[\s/>])`).test(source)
}

function callsHelper(source: string, local: string): boolean {
  return new RegExp(String.raw`(?<![\w.])${escape(local)}\s*\(`).test(source)
}

function declaresLocally(source: string, name: string): boolean {
  return new RegExp(
    String.raw`(?:function|class|const|let|var)\s+${escape(name)}\b|export\s+\{[^}]*\b${escape(name)}\b[^}]*\}\s*;?\s*$`,
    'm'
  ).test(source)
}

/** Value names the shared module's entry point exports (`export { … }` lists). */
function sharedExports(module: string): Set<string> {
  const entry = readFileSync(Bun.resolveSync(module, SOURCE_ROOT), 'utf8')
  const names = new Set<string>()
  for (const match of entry.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const raw of (match[1] ?? '').split(',')) {
      const entryName = raw
        .trim()
        .split(/\s+as\s+/)
        .at(-1)
        ?.trim()
      if (entryName && !entryName.startsWith('type ')) names.add(entryName)
    }
  }
  return names
}

function matrixPatterns(): string[] {
  const markdown = readFileSync(MATRIX_PATH, 'utf8')
  const matrix = markdown.split('## Matrix')[1]?.split('\n## ')[0] ?? ''
  return matrix
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) => line.split('|')[2]?.trim() ?? '')
    .filter((cell) => cell && cell !== 'Pattern' && !/^-+$/.test(cell))
}

describe('AI Elements composition', () => {
  test('the composition list names exactly the patterns of the coverage matrix', () => {
    const listed = AGENT_VIEW_COMPOSITIONS.map(({ pattern }) => pattern)
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed.toSorted()).toEqual(matrixPatterns().toSorted())
  })

  for (const composition of [...AGENT_VIEW_COMPOSITIONS, ...LEAD_COMPOSITIONS]) {
    test(`${composition.pattern} is composed from the shared ${composition.components.join(
      ' and '
    )} in ${composition.consumer}`, () => {
      const source = readFileSync(`${SOURCE_ROOT}${composition.consumer}`, 'utf8')
      const bindings = importedBindings(source, composition.module)
      const shared = sharedExports(composition.module)

      for (const name of composition.components) {
        // The canonical component exists in the shared package...
        expect(shared.has(name), `${composition.module} exports ${name}`).toBe(true)
        // ...the consumer imports it by value from that module...
        const local = bindings.get(name)
        expect(local, `${composition.consumer} imports ${name} from ${composition.module}`).toBe(
          name
        )
        // ...uses it, and has no local stand-in of the same name.
        const used = composition.called ? callsHelper(source, name) : rendersJsx(source, name)
        expect(
          used,
          `${composition.consumer} ${composition.called ? 'calls' : 'renders'} ${name}`
        ).toBe(true)
        expect(declaresLocally(source, name), `${composition.consumer} redefines ${name}`).toBe(
          false
        )
      }
    })
  }
})
