// An app made of @adea-ai/ui's interactive components, built by tests/unit/shared-helpers.test.ts to
// check that everything the compiled components import from Solid is shared by the host. They are
// components the host does not share (shared ones are not compiled into an app).
import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Toggle } from '@adea-ai/ui/components/ui/toggle'
import { createSignal } from 'solid-js'

function Fixture() {
  const [value, setValue] = createSignal('a')
  const [on, setOn] = createSignal(false)
  return (
    <div class="flex gap-2">
      <RadioGroup value={value()} onChange={setValue}>
        <RadioGroupItem value="a" label="A" />
        <RadioGroupItem value="b" label="B" />
      </RadioGroup>
      <Tabs value={value()} onChange={setValue}>
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
        <TabsContent value="a">First</TabsContent>
      </Tabs>
      <Toggle pressed={on()} onChange={setOn} aria-label="On" />
      <a href="https://adea.dev">A link</a>
      <math>
        <mi>x</mi>
      </math>
    </div>
  )
}

export default defineApp({
  id: 'dev.example.ui-fixture',
  name: 'UI fixture',
  description: 'Interactive components',
  icon: () => null,
  layout: fullWidth,
  surface: 'dev',
  main: async () => Fixture,
})
