import { Blocks, Bot, KeyRound, Plug, Waypoints } from '@lucide/solid'

import { LinkList, LinkRow } from '../link-row'
import { RemotePage } from '../shell/remote-page'

/**
 * Everything your agents reach outside ADEA (adea#430): plugins and the services and MCP servers
 * they bring, agents that live with another provider, and the accounts models run on. What a
 * machine shares and allows belongs to that machine, under Machines.
 */
export function ConnectionsPage() {
  return (
    <RemotePage title="Connections">
      <LinkList label="Connections">
        <LinkRow
          to="/connections/plugins"
          icon={<Blocks aria-hidden="true" />}
          title="Plugins"
          description="Skills and tools for your agents"
        />
        <LinkRow
          to="/connections/plugins"
          search={{ view: 'services' }}
          icon={<Plug aria-hidden="true" />}
          title="Services"
          description="Accounts your agents work in"
        />
        <LinkRow
          to="/connections/plugins"
          search={{ view: 'mcp' }}
          icon={<Waypoints aria-hidden="true" />}
          title="MCP servers"
          description="Servers that give agents tools"
        />
        <LinkRow
          to="/connections/agents"
          icon={<Bot aria-hidden="true" />}
          title="Connected agents"
          description="Agents that live with another provider"
        />
        <LinkRow
          to="/connections/providers"
          icon={<KeyRound aria-hidden="true" />}
          title="Provider accounts"
          description="What your models run on"
        />
      </LinkList>
      <p class="text-muted-foreground mt-4 text-xs">
        Telegram, Slack and Discord are connected in ADEA on your computer.
      </p>
    </RemotePage>
  )
}
