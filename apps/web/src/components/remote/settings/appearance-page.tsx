import { AppearancePanel } from '@adea-ai/app-framework/appearance-surface'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'

import { THEME_STYLESHEETS } from '../../../lib/theme-stylesheets'

/** Themes, colours, typefaces and text sizes for this browser. */
export default function AppearanceSettings() {
  return (
    <ThemeProvider {...THEME_STYLESHEETS}>
      <AppearancePanel />
    </ThemeProvider>
  )
}
