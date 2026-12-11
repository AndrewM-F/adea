import { useService } from '@adea-ai/app-sdk/host'
import type { Component } from 'solid-js'

import '../services'

/**
 * A Settings page whose panel the shell draws: Adea's own pages read the account, the workspace
 * and the machines the shell holds, so their body is the shell's panel for the page.
 */
export function shellSettingsPage(page: string): Component {
  return () => <>{useService('settings')?.renderPage(page)}</>
}
