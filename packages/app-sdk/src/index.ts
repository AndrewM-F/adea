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
  APP_SETTINGS_STORAGE_KEY,
  APP_STORAGE_KEY_PREFIX,
  coerceSetting,
  resolveSettings,
  settingDefaults,
  valueSettingFields,
  type AppSecretSettingField,
  type AppSettingField,
  type AppSettingValue,
  type AppSettingValues,
  type AppValueSettingField,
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
  AppHostError,
  AppHostProvider,
  createAppHost,
  createStaticAppHost,
  fetchFromSidecar,
  useAppActive,
  useAppHost,
  useAppSecrets,
  useAppSetting,
  useAppSettings,
  useAppStorage,
  useAssetUrl,
  useClipboard,
  useNotify,
  useOpenExternal,
  useProject,
  useService,
  useSidecar,
  useSidecarFetch,
  useToolbarMount,
  type AppClipboard,
  type AppHost,
  type AppNotice,
  type AppProject,
  type AppSecrets,
  type AppServices,
  type AppSidecarState,
  type AppStorage,
} from './host'
