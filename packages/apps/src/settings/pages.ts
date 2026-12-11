import type { AppSettingsPage } from '@adea-ai/app-sdk/define'

/** A Settings page Adea draws itself (see `shellSettingsPage`), loaded when it first opens. */
export function shellPage(page: Omit<AppSettingsPage, 'body'>): AppSettingsPage {
  return {
    ...page,
    body: () => import('./page').then(({ shellSettingsPage }) => shellSettingsPage(page.id)),
  }
}
