import type { Locator, Page } from '@playwright/test'

/** The Agent view: the conversation sidebar, the main pane and the Threads sidebar. */
export class Conversations {
  readonly sidebar: Locator
  readonly threads: Locator

  constructor(private readonly page: Page) {
    this.sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    this.threads = page.getByRole('complementary', { name: 'Threads' })
  }

  get nav() {
    return this.sidebar.getByRole('navigation', { name: 'Conversations' })
  }
  get list() {
    return this.nav.getByRole('region', { name: 'Conversations' })
  }
  get agents() {
    return this.nav.getByRole('button', { name: 'Agents', exact: true })
  }
  get synced() {
    return this.nav.getByRole('button', { name: 'Synced', exact: true })
  }
  get markAllRead() {
    return this.nav.getByRole('button', { name: /^Mark all read/ })
  }
  /** The heading button that starts a new conversation (not the draft row it creates). */
  get newConversation() {
    return this.list.getByRole('button', { name: 'New conversation', exact: true }).first()
  }
  get startWithAgent() {
    return this.list.getByRole('button', { name: 'Start with an Agent', exact: true })
  }
  get resizeHandle() {
    return this.sidebar.getByRole('separator', { name: 'Resize workspace navigation' })
  }

  /** The Agents roster page in the main pane. */
  get roster() {
    return this.page.getByRole('region', { name: 'Agents' })
  }
  agentCard(name: string): Locator {
    return this.roster.getByRole('article', { name })
  }
  /**
   * Opens the Agents roster and waits until the workspace lead is ready. The app provisions Octy
   * when the Agent view first mounts, so data read before this may not hold the lead yet.
   */
  async leadReady(): Promise<void> {
    await this.agents.click()
    await this.agentCard('Octy').getByText('Ready', { exact: true }).waitFor()
  }
  get syncedPage() {
    return this.page.getByRole('region', { name: 'Synced' })
  }

  /** The composer of the open conversation or draft. */
  get composer() {
    return this.page.getByRole('region', { name: 'Message composer' })
  }
  get message() {
    return this.composer.getByRole('textbox', { name: 'Message' })
  }
  get send() {
    return this.composer.getByRole('button', { name: 'Send message' })
  }
  get suggestedPrompts() {
    return this.page.getByRole('group', { name: 'Suggested prompts' })
  }
  /** The composer's status line: why the last send failed. */
  get sendStatus() {
    return this.composer.locator(':scope > p[role="status"]')
  }
  /** A bottom-bar pill by its label ("Talking to", "Model", "Who pays"). */
  pill(label: 'Talking to' | 'Model' | 'Who pays'): Locator {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - fixed label union, anchored
    return this.composer.getByRole('button', { name: new RegExp(`^${label}: `) })
  }
  /** The menu a pill opens, named like the pill. */
  pillMenu(label: 'Talking to' | 'Model' | 'Who pays'): Locator {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - fixed label union, anchored
    return this.page.getByRole('menu', { name: new RegExp(`^${label}: `) })
  }

  /** A conversation row in the sidebar, by its label ("Octy · Release notes"). */
  row(label: string): Locator {
    return this.list.getByRole('button', { name: label, exact: true })
  }
  rowOptions(label: string): Locator {
    return this.list.getByRole('button', { name: `Conversation options for ${label}` })
  }
  rowDelete(label: string): Locator {
    return this.list.getByRole('button', { name: `Delete conversation ${label}`, exact: true })
  }

  /** The open conversation's header, transcript and actions. */
  get transcript() {
    return this.page.getByRole('log', { name: /message history$/ })
  }
  get people() {
    return this.page.getByRole('navigation', { name: 'People in this conversation' })
  }
  conversationAction(
    name:
      | 'Search this conversation'
      | 'Add people or agents'
      | 'Mark conversation read'
      | 'Open conversation details'
  ): Locator {
    return this.page.getByRole('main').getByRole('button', { name, exact: true })
  }
}
