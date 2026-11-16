import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { RefreshCw } from 'lucide-solid'
import type { InstalledSkill } from '@adea-ai/types/dev-runtime'
import { For, Show, createResource } from 'solid-js'

export type InstalledSkillsReader = () => Promise<readonly InstalledSkill[] | undefined>

export default function SkillsPane(props: { read: InstalledSkillsReader }) {
  const [skills, { refetch }] = createResource(() => props.read())
  return (
    <Show when={!skills.error && (skills.loading || skills.latest !== undefined)}>
      <SettingsSection
        title="On this device"
        action={
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Rescan"
            aria-label="Rescan installed skills"
            disabled={skills.loading}
            onClick={() => void refetch()}
          >
            <RefreshCw aria-hidden="true" />
          </ActionButton>
        }
      >
        <Show
          when={skills.latest}
          fallback={<EmptyDescription role="status">Loading skills…</EmptyDescription>}
        >
          {(list) => (
            <Show
              when={list().length > 0}
              fallback={<EmptyDescription role="status">No skills installed.</EmptyDescription>}
            >
              <For each={list()}>
                {(skill) => (
                  <SettingsRow label={skill.name} description={skill.description}>
                    <Badge variant="outline" title={skill.path}>
                      {skill.source}
                    </Badge>
                  </SettingsRow>
                )}
              </For>
            </Show>
          )}
        </Show>
      </SettingsSection>
    </Show>
  )
}
