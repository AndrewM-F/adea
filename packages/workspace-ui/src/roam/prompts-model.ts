import type { RoamError } from '@adea-ai/types/roam/core'
import type { RoamPromptFilesName } from '@adea-ai/types/roam/prompts'

export function promptErrorCopy(error: unknown): string {
  const { code, reason } = (error ?? {}) as Partial<RoamError>
  if (code === 'conflict')
    return 'Someone changed this text meanwhile. Copy yours, then open it again.'
  if (reason === 'inherited') return 'This is set outside this workspace. Change it there.'
  if (reason === 'lives_here') return 'This is set in this workspace. Remove it instead.'
  if (code === 'forbidden') return 'Your role here doesn’t allow that.'
  if (code === 'not_found') return 'That is no longer in this workspace.'
  if (code === 'too_large') return 'This chat is too long to show its prompt.'
  if (code === 'unavailable') return 'Pi Roam isn’t running. Check again once it is.'
  return 'That didn’t work. Try again.'
}

type FileRow = Readonly<{
  files: RoamPromptFilesName
  title: string
  help: string
  switches: readonly Readonly<{ key: string; label: string; help: string }>[]
}>

/** The files that reach the agents, in the order the settings page lists them. */
export const FILE_ROWS: readonly FileRow[] = [
  {
    files: 'agentsFiles',
    title: 'AGENTS.md',
    help: 'Rules for agents, read from AGENTS.md files.',
    switches: [
      {
        key: 'workingFolder',
        label: 'Project rules',
        help: 'AGENTS.md in the folder a chat works in, and in the folders above it.',
      },
      {
        key: 'machineGlobal',
        label: 'Rules on the machine',
        help: 'Your own AGENTS.md on the machine a chat works on.',
      },
      {
        key: 'serverGlobal',
        label: 'Rules on this computer',
        help: 'Your own AGENTS.md on the computer Pi Roam runs on.',
      },
    ],
  },
  {
    files: 'skills',
    title: 'Skills',
    help: 'Agents see a skill’s name and description, and read the rest only when they need it.',
    switches: [
      { key: 'project', label: 'Project skills', help: 'Skills in the folder a chat works in.' },
      { key: 'user', label: 'Your skills', help: 'Skills in your home folder.' },
    ],
  },
  {
    files: 'templates',
    title: 'Prompt templates',
    help: 'Prompts you pick with / in a chat. A template is filled in only when you pick it.',
    switches: [
      {
        key: 'project',
        label: 'Project templates',
        help: 'Templates in the folder a chat works in.',
      },
      { key: 'user', label: 'Your templates', help: 'Templates in your home folder.' },
    ],
  },
]

/** A section of the prompt, by the key Roam gives it. */
export function sectionTitle(key: string): string {
  // A file's own section is named by its path.
  if (key.includes('/') || key.includes('\\')) return key
  const words = key
    .replace(/^pi\./, '')
    .replace(/[._:-]+/g, ' ')
    .trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Section'
}
