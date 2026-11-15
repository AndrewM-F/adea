// The service command-line tools on this machine, for Settings › Connections. The shell looks
// them up by name; nothing here names a path or runs a tool.
import type { ServiceCli, ServiceClisService } from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

export const desktopServiceClisService: ServiceClisService = Object.freeze({
  scan: async () =>
    (await invoke<{ installed: readonly ServiceCli[] }>('service_clis_scan')).installed,
})
