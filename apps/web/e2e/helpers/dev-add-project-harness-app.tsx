import './harness.css'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Show, Suspense, createSignal, lazy } from 'solid-js'
import { render } from 'solid-js/web'

// The Dev sidebar opens the project picker from "New project" and from a project's
// "Add repository…" item; the picker loads with its first open.
const ProjectPicker = lazy(() =>
  import('../../../../packages/dev-view/src/sidebar/project-picker').then((module) => ({
    default: module.ProjectPicker,
  }))
)

/** The existing project "Add repository…" binds; the register never mints one itself. */
const PROJECT_ID = '0d9e4f1a-1111-4000-8000-00000000c10d'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The fixture host's folders: what `dev.project.browse` lists under each directory. */
const TREE: Record<string, string[]> = {
  '/Users/fixture': ['.config', 'Developer', 'Documents'],
  '/Users/fixture/Developer': ['adea', 'agent-sim', 'cortana'],
  '/Users/fixture/Developer/adea': ['apps', 'packages'],
  '/Users/fixture/Developer/agent-sim': [],
  '/Users/fixture/Developer/cortana': [],
  '/Users/fixture/Documents': [],
}

type Fixture = {
  cancelPicker?: boolean
  /** The native panel answers only when the test calls `window.answerPicker`. */
  deferPicker?: boolean
  failCreate?: boolean
  githubRepositories?: unknown[]
}
declare global {
  interface Window {
    fixture?: Fixture
    answerPicker?: (path: string) => void
  }
}

function Harness() {
  const [operations, setOperations] = createSignal<string[]>([])
  const [announcement, setAnnouncement] = createSignal('')
  const [mode, setMode] = createSignal<'new' | 'existing'>()
  const [createdNames, setCreatedNames] = createSignal<string[]>([])
  const [createdIds, setCreatedIds] = createSignal<string[]>([])
  const [imports, setImports] = createSignal<Record<string, unknown>[]>([])
  const [clones, setClones] = createSignal<Record<string, unknown>[]>([])
  const [newRepositories, setNewRepositories] = createSignal<Record<string, unknown>[]>([])
  const [importedIds, setImportedIds] = createSignal<string[]>([])
  const [pickerCalls, setPickerCalls] = createSignal(0)

  const execute = async (command: DevCommand): Promise<DevReply> => {
    setOperations((current) => [...current, command.operation])
    const body = command.body as Record<string, unknown>
    const ok = (value: unknown): DevReply => ({
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: true,
      value,
    })
    const refuse = (message: string): DevReply => ({
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: false,
      error: { code: 'unauthorized_root', retryable: false, message },
    })
    switch (command.operation) {
      case 'dev.project.bookmarks':
        return ok({
          items: [
            {
              id: 'work',
              label: 'platform',
              kind: 'repository',
              canonicalRoot: '/srv/work/platform',
              state: 'active',
            },
            {
              id: 'gone',
              label: 'revoked',
              kind: 'repository',
              canonicalRoot: '/srv/revoked',
              state: 'revoked',
            },
          ],
        })
      case 'dev.project.browse': {
        const partial = String(body.partialPath)
        const directory = partial.replace(/^~/, '/Users/fixture').replace(/\/$/, '')
        const names = TREE[directory]
        if (!names) return refuse(`no folder at ${directory}`)
        return ok({
          parentPath: directory,
          entries: names.map((name) => ({ name, fullPath: `${directory}/${name}` })),
        })
      }
      case 'dev.project.authorizeRoot': {
        const absolutePath = String(body.absolutePath)
        if (absolutePath.startsWith('/Users/fixture/Documents'))
          return refuse(`${absolutePath} is not authorized for import`)
        return ok({
          id: `bookmark:${absolutePath}`,
          label: absolutePath.split('/').at(-1),
          kind: 'repository',
          canonicalRoot: absolutePath,
          state: 'active',
        })
      }
      case 'dev.project.import':
        if (
          typeof body.projectId !== 'string' ||
          !UUID.test(body.projectId) ||
          Object.keys(body).toSorted().join(',') !== 'projectId,rootBookmarkId'
        )
          throw new Error('Unexpected import body: ' + JSON.stringify(body))
        setImports((current) => [...current, body])
        return ok({ id: body.projectId })
      case 'dev.github.repositories':
        return ok(
          window.fixture?.githubRepositories ?? [
            {
              nameWithOwner: 'fixture/repository',
              url: 'https://github.com/fixture/repository',
              visibility: 'private',
              updatedAt: '2026-10-07T00:00:00Z',
              isFork: false,
            },
            {
              nameWithOwner: 'fixture-org/platform',
              url: 'https://github.com/fixture-org/platform',
              visibility: 'private',
              updatedAt: '2026-10-08T00:00:00Z',
              isFork: false,
            },
          ]
        )
      case 'dev.gitlab.repositories':
        return ok([
          {
            nameWithOwner: 'fixture-group/platform/widgets',
            url: 'https://gitlab.com/fixture-group/platform/widgets',
            visibility: 'internal',
            updatedAt: '2026-10-09T00:00:00Z',
            isFork: false,
          },
        ])
      case 'dev.project.clone':
        setClones((current) => [...current, body])
        return ok({ id: body.projectId })
      case 'dev.project.createNew':
        setNewRepositories((current) => [...current, body])
        return ok({
          project: { id: body.projectId },
          workspaceRoot: `/Users/fixture/Adea/Projects/${String(body.name).toLowerCase()}`,
        })
      default:
        throw new Error('Unexpected fixture operation: ' + command.operation)
    }
  }

  return (
    <>
      <Button type="button" onClick={() => setMode('new')}>
        New project
      </Button>
      <Button type="button" onClick={() => setMode('existing')}>
        Add repository…
      </Button>
      <Suspense fallback={null}>
        <Show when={mode()}>
          {(current) => (
            <ProjectPicker
              scope={{ accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' }}
              execute={execute}
              announce={setAnnouncement}
              pickFolder={async () => {
                setPickerCalls((count) => count + 1)
                if (window.fixture?.deferPicker)
                  return new Promise<string>((resolve) => (window.answerPicker = resolve))
                return window.fixture?.cancelPicker ? null : '/Users/fixture/Developer/cortana'
              }}
              {...(current() === 'existing'
                ? { project: { id: PROJECT_ID, name: 'Fixture project' } }
                : {
                    onCreateProject: async (name: string) => {
                      if (window.fixture?.failCreate) throw new Error('offline')
                      const id = crypto.randomUUID()
                      setCreatedNames((names) => [...names, name])
                      setCreatedIds((ids) => [...ids, id])
                      return id
                    },
                  })}
              onImported={(projectId) => setImportedIds((ids) => [...ids, projectId ?? 'local'])}
              onClose={() => setMode(undefined)}
            />
          )}
        </Show>
      </Suspense>
      <output data-testid="ready">ready</output>
      <output data-testid="operations">{JSON.stringify(operations())}</output>
      <output data-testid="announcement">{announcement()}</output>
      <output data-testid="created-names">{JSON.stringify(createdNames())}</output>
      <output data-testid="created-ids">{JSON.stringify(createdIds())}</output>
      <output data-testid="imports">{JSON.stringify(imports())}</output>
      <output data-testid="clones">{JSON.stringify(clones())}</output>
      <output data-testid="new-repositories">{JSON.stringify(newRepositories())}</output>
      <output data-testid="imported-ids">{JSON.stringify(importedIds())}</output>
      <output data-testid="picker-calls">{pickerCalls()}</output>
    </>
  )
}

render(() => <Harness />, document.getElementById('harness-root')!)
