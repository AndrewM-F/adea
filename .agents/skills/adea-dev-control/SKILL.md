---
name: adea-dev-control
description: Control, inspect, pull, restart, and verify the running Adea (Dev) desktop app from any agent or harness without killing Herdr terminals. Use when testing UI/shell changes live, pulling merged MRs into Adea (Dev), inspecting live UI/console/logs, reading/sending Herdr terminal I/O, or invoking desktop shell and Dev Runtime operations.
---

# Adea (Dev) Agent Control Plane

Adea (Dev) exposes an owner-only local control socket (`$ADEA_DEV_CONTROL_SOCKET`, default `~/Library/Application Support/Adea Live/dev-control.sock`) and installs a global CLI shim at `~/.local/bin/adea-dev` (also available as `bun run desktop:ctl` inside this repo, or `adea dev`). ACP harnesses running inside Adea (Dev) also receive the `adea-dev` MCP server automatically.

## Fast Development Loop

1. **Orient in one call:**
   ```bash
   adea-dev context
   ```
   Returns app version/PID, git HEAD/dirty/behind, active UI route/title/error count, projects, active sessions, and live Herdr terminals.

2. **Ship & pull into Adea (Dev) (Herdr terminals stay alive):**
   After your MR merges to `main`:
   ```bash
   adea-dev pull --wait --json
   ```
   Fast-forwards the managed `Adea (Dev)` worktree, installs/rebuilds workspace deps if needed, triggers the lightest safe refresh (Vite reload, shell-only restart, or full runner restart), waits until the control socket is back online, and focuses the window.

   When `main` pins a newer Octy (Pi) host, the pull fetches and verifies it before it moves the checkout, and the shell restart starts it. If the host cannot be fetched, the pull stops, says why, and the running app keeps the host it has. A restart ends any Octy turn still running on this machine, so wait for it first. A host you name yourself with `ADEA_PI_HOST_BUNDLE` and `ADEA_PI_HOST_BUNDLE_SHA256` is left alone, unless its digest is one this repository has pinned.

3. **Verify live UI & logs:**
   ```bash
   adea-dev ui snapshot --max 40          # visible interactive elements with refs (e1, e2, ...)
   adea-dev ui click --ref e5             # or --text / --label / --role / selector
   adea-dev ui type --ref e8 "hello" --submit
   adea-dev ui key k --meta               # Cmd+K
   adea-dev ui wait --text "Settings"
   adea-dev ui console --level error      # check for renderer errors
   adea-dev screenshot --out /tmp/adea.png
   adea-dev logs --no-noise --lines 60    # add --follow (-f) to stream live
   ```

## Full App Access

- **Desktop shell commands (all registered `commands.ts` handlers):**
  ```bash
  adea-dev shell desktop_preferences_snapshot
  adea-dev shell usage_limits_read
  ```
- **Dev Runtime (320+ operations across projects, sessions, git, gitbutler, browser, files, resources, etc.):**
  ```bash
  adea-dev runtime list dev.git.
  adea-dev runtime dev.project.list '{}'
  ```
- **Direct Herdr terminal I/O:**
  ```bash
  adea-dev terminal list
  adea-dev terminal read <id> --lines 100
  adea-dev terminal send <id> "bun test" --enter
  ```
- **Targeted restarts (never kill Herdr `serve`/`hold`):**
  ```bash
  adea-dev restart --shell --wait   # shell only (Vite stays up)
  adea-dev restart --vite           # Vite only (shell stays up)
  adea-dev restart --full --wait    # full runner restart
  ```
- **MCP mode (for external MCP clients):**
  ```bash
  adea-dev mcp
  ```
