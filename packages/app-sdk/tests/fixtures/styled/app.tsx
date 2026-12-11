// An app with its own CSS and Tailwind classes, built by tests/unit/app-css.test.ts.
import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'

import './app.css'

function Styled() {
  return <div class="flex gap-3 styled-app">Styled</div>
}

export default defineApp({
  id: 'dev.example.styled',
  name: 'Styled',
  description: 'An app with CSS',
  icon: () => null,
  layout: fullWidth,
  surface: 'dev',
  main: async () => Styled,
})
