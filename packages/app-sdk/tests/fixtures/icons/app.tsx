// An app with one icon the host shares (Search) and one it doesn't (Banana), built by
// tests/unit/shared-icons.test.ts.
import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { Banana, Search } from '@lucide/solid'

function Icons() {
  return (
    <div class="flex gap-2">
      <Search />
      <Banana />
    </div>
  )
}

export default defineApp({
  id: 'dev.example.icons',
  name: 'Icons',
  description: 'Two icons',
  icon: Search,
  layout: fullWidth,
  surface: 'dev',
  main: async () => Icons,
})
