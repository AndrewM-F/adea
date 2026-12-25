import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { FolderTree, PanelBottomClose } from '@lucide/solid'
import { Show } from 'solid-js'

import { FileTypeIcon } from '../file-icons/file-icon'
import { shortcutAria, shortcutTooltip } from '../shortcut-tooltip'

/**
 * The Files section's bar. Expanded, it heads the section with what the shown pane acts on (the
 * workspace folder for Files, the branch for Git; the pane's own name while there is none) and an accent Collapse control; collapsed, it
 * is all that stays of the section, at the sidebar's foot, reading "Files" with the control that
 * opens it again. Same height as the Files / Git switch, so the sidebar does not jump.
 */
export function FilesSectionBar(props: {
  expanded: boolean
  label?: string | undefined
  /** The glyph before the label: a folder for Files (and SSH folders), a branch for Git. */
  icon?: 'folder' | 'branch'
  onToggle(): void
}) {
  const action = () => (props.expanded ? 'Collapse files' : 'Expand files')
  return (
    <div class="dev-sidebar-files__bar" data-expanded={props.expanded ? '' : undefined}>
      <Show when={props.expanded}>
        <Show
          when={props.icon === 'folder'}
          fallback={<FileTypeIcon icon="git" class="dev-sidebar-files__bar-icon" />}
        >
          <FileTypeIcon path="" folder open class="dev-sidebar-files__bar-icon" />
        </Show>
      </Show>
      <span class="dev-sidebar-files__bar-label" title={props.label}>
        {props.expanded ? (props.label ?? (props.icon === 'branch' ? 'Git' : 'Files')) : 'Files'}
      </span>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip={action()}
        tooltipShortcut={shortcutTooltip('dev.files-toggle')}
        aria-keyshortcuts={shortcutAria('dev.files-toggle')}
        aria-label={action()}
        aria-expanded={props.expanded ? 'true' : 'false'}
        aria-controls={props.expanded ? 'dev-utility-panel-left' : undefined}
        onClick={(event) => {
          const hadFocus = document.activeElement === event.currentTarget
          props.onToggle()
          // The bar swaps between the section's head and the sidebar's foot; keep focus on its
          // control so the keyboard can flip it straight back.
          if (hadFocus)
            requestAnimationFrame(() =>
              document.querySelector<HTMLElement>('.dev-sidebar-files__bar > button')?.focus()
            )
        }}
      >
        <Show when={props.expanded} fallback={<FolderTree aria-hidden="true" />}>
          <PanelBottomClose aria-hidden="true" />
        </Show>
      </ActionButton>
    </div>
  )
}
