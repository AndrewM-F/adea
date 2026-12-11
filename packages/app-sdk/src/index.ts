/**
 * `@adea-ai/app-sdk`: build an Adea app.
 *
 *   import { defineApp, view, fullWidth } from '@adea-ai/app-sdk'
 *
 *   export default defineApp({
 *     id: 'com.example.notes',
 *     name: 'Notes',
 *     description: 'Notes beside your agents.',
 *     icon: NotebookIcon,
 *     surface: 'dev',
 *     layout: { sidebar: true, utilities: false },
 *     main: view(() => import('./notes'), 'NotesView'),
 *     sidebar: view(() => import('./notes-sidebar'), 'NotesSidebar'),
 *     settings: [{ key: 'sort', label: 'Sort', type: 'choice', default: 'recent', options: [...] }],
 *   })
 *
 * Views read Adea through hooks (`useAppHost`, `useService`, `useAppSetting`, `useNotify`) and
 * compose the shell pieces from `@adea-ai/app-sdk/shell`. docs/specs/app-packages.md has the
 * whole contract.
 */
export {
  AppDefinitionError,
  defineApp,
  fullWidth,
  view,
  type AppCommand,
  type AppDefinition,
  type AppLayout,
  type AppOrigin,
  type AppSurface,
  type AppViewLoader,
} from './define'
export {
  coerceSetting,
  resolveSettings,
  settingDefaults,
  type AppSettingField,
  type AppSettingValue,
  type AppSettingValues,
} from './settings'
export {
  findApp,
  registerApps,
  registeredApps,
  registeredAppsSnapshot,
  unregisterApp,
  type RegisteredApp,
} from './registry'
export {
  AppHostProvider,
  createAppHost,
  createStaticAppHost,
  useAppActive,
  useAppHost,
  useAppSetting,
  useAppSettings,
  useNotify,
  useOpenExternal,
  useProject,
  useService,
  useSidecar,
  useToolbarMount,
  type AppHost,
  type AppNotice,
  type AppProject,
  type AppServices,
  type AppSidecarState,
} from './host'
