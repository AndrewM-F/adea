import './harness.css'
import { render } from '@solidjs/web'
import { PluginsDialog } from '@adea-ai/workspace-ui/plugins-dialog'
import type { WorkspacePlugin, WorkspacePluginsProvider } from '@adea-ai/workspace-ui/platform'

let complete!: (items: readonly WorkspacePlugin[]) => void
const pending = new Promise<readonly WorkspacePlugin[]>((resolve) => {
  complete = resolve
})
const provider: WorkspacePluginsProvider = {
  list: () => pending,
  requestInstall: async () => [],
}
const connector: WorkspacePlugin = {
  auth: 'workspace',
  category: 'Productivity',
  capabilities: [],
  description: 'Synthetic catalog entry for browser verification.',
  iconKey: 'missing',
  id: 'plugin:catalog-fixture:entry',
  kind: 'connector',
  name: 'Catalog fixture',
  ownership: 'public',
  publisher: 'Synthetic fixture',
  source: 'catalog-fixture',
  surfaces: ['mcp'],
  installed: false,
  installationStatus: 'available',
}
window.pluginsLoadingHarness = { complete: () => complete([connector]) }
render(
  () => <PluginsDialog open onClose={() => {}} provider={provider} />,
  document.querySelector('#harness-root')!
)

declare global {
  interface Window {
    pluginsLoadingHarness: { complete(): void }
  }
}
