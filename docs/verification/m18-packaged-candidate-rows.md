# M18 packaged-candidate rows: run procedures

The [M18 evidence manifest](../plans/m18-evidence-manifest.json) marks 16 rows
`needs-packaged-candidate`. This page gives each of them, and the portable export
round trip (release checklist step L32, issue #1226), one runnable procedure against an
installed macOS dev build. Each procedure says what to run, what you should see, what to
save, and what counts as pass or fail.

**Model for live rows:** every row that needs a real model call uses **OpenCode Go**
(provider `opencode-go`) with **MiMo 2.6 Flash** (`mimo-v2.6-flash`), the key already set
up on the test Mac. Record the provider and model id in evidence, never the key.

It uses only what exists on adea `main`. Where a part of a row cannot be shown with what
is on `main`, the row says **GAP** and names the missing piece. A row with a GAP can pass
only the parts it lists; the GAP stays open on the manifest row.

The live-run journey itself (blocked before a key, lead turn, child, cancel, question,
spend cap, revoke) is the Pi Durable live-run runbook, steps 1 to 11. This page refers to
it as "runbook step N" and does not repeat it.

## Before you start

### 1. Check the build (checklist L01)

Run this on the Mac, in a clone of `adea-ai/adea`, with the tag the About panel shows:

```sh
git fetch --tags origin
bun scripts/live-run-build-check.mjs <tag from About panel>
```

It prints one JSON line. It passes (exit 0) only when both of these hold:

- The tag's commit is on `origin/main`. Tags cut before main's history was rewritten
  (2026-11-04), such as `v0.113.0` to `v0.115.0`, fail this check, so cut a new dev tag
  from current `main`.
- The tag's `apps/desktop/shell/src/pi-device/pi-host-pin.json` names a pi-host
  `workspace-vX.Y.Z` at or above `workspace-v9.1.1`, with a 64-hex sha256.

The check never fetches. To also compare with a pi-host release you read elsewhere, add
`--expect-pi-host <release>`. Save the JSON line as `L01/build-check.json`.

Do not use `git tag --contains <commit>` for this: the commits older notes name are not on
the rewritten `main`.

### 2. Set the shell variables

Use one Terminal for the whole run:

```sh
export ADEA="$HOME/src/adea"                     # clone checked out at the candidate tag
export APP="$(ls -d /Applications/Adea*.app | head -1)"
export TAG="<candidate tag>"
export EV="$HOME/adea-live-run/$TAG"             # evidence root
mkdir -p "$EV"
git -C "$ADEA" checkout --detach "$TAG"
(cd "$ADEA" && bun install --frozen-lockfile)
```

`ADEA` must be at the same tag as the installed build. Each row writes under `$EV/<row>/`.

### 3. Evidence rules

- Every row's folder holds `result.md`. It gives the row id, `PASS`, `FAIL` or
  `PARTIAL (GAP …)`, the time, and one line per expected observation saying seen or not
  seen. Copy any error text word for word.
- Screenshots go in the row folder (`Cmd-Shift-4`, then move the file there).
- Where a step says "save the log", save the command's whole output with `tee`.
- Never save a key, a token or a database URL. The canary grep steps save only counts.
- After the run, copy `$EV` to the evidence share. The M18 owner then attaches each row
  folder as `candidateEvidence` on its manifest row.

### 4. Find the pi-host process

Several rows stop the desktop's local pi-host on purpose:

```sh
pgrep -fl 'pi-host/pi-host.js'        # one line: <pid> <bun> …/pi-host/pi-host.js
kill -9 "$(pgrep -f 'pi-host/pi-host.js')"
```

The app's supervisor restarts it, after verifying the bundle digest first.

## Rows

### REQ-059: provider keys stay on the device

**Needs:** the installed build, an OpenCode Go key, and the Mac signed in to the macOS keychain.

**Steps:**

1. Run the packaged vault lane against the installed app:

   ```sh
   bun "$ADEA/scripts/test-m10-33-packaged-vault.mjs" --app-bundle "$APP" \
     --artifact "$EV/REQ-059/packaged-vault.json" --source-commit "$(git -C "$ADEA" rev-parse HEAD)" \
     | tee "$EV/REQ-059/packaged-vault.log"
   ```

2. Run the manager journey in the app, in one pass:
   1. Settings, Provider keys, **Add a provider key**: provider `opencode-go`, paste the key.
   2. Add a label if the form offers one.
   3. Quit the app (`Cmd-Q`), relaunch it, and confirm the key is still listed (it was
      reconnected from the keychain).
   4. **Revoke the opencode-go key**, then **Revoke**. Add the key back afterwards.
3. Confirm the key never left the device:

   ```sh
   security find-generic-password -s com.adea.desktop.dev-runtime >/dev/null && echo vault-key-present
   ```

   After the revoke, the provider row is gone and a model refresh shows the lead blocked.

**Expect:**

- The lane exits 0.
- "opencode-go key revoked." appears.
- The vault keychain item exists, and no key text appears in any screenshot or log.

**Save:** `packaged-vault.json`, `packaged-vault.log`, and screenshots before and after
the relaunch and after the revoke.

**Pass:** all of the above. **Fail:** the lane fails, or the key is missing after the
relaunch, or the key still works after the revoke.

Every API-key provider in Settings, Connections reaches the local pi-host
(`PI_DEVICE_CREDENTIAL_PROVIDERS` is the full provider catalog), so the earlier
`openai`-only gap is closed.

### REQ-134: reconnect, several tabs and a slow client converge

**Needs:** signed in; the desktop as the primary device; octy.ink open in two browser tabs
and on the phone, each approved as in runbook step 9.

**Steps:**

1. Start a delegating lead turn on the desktop (runbook step 5).
2. While it runs, watch the conversation in both tabs and on the phone.
3. Throttle tab 2. In Chrome DevTools, Network, set the preset to Slow 4G for 60 s, then
   No throttling.
4. In tab 1, switch the network off and on again (DevTools, Network, Offline for 30 s).
5. Ask a lead question (runbook step 8) and leave the card unanswered. Reload tab 2 and
   relaunch the desktop app.

**Expect:**

- After the throttle and after the offline period, every client shows the same final
  answer and the same child state, with no duplicate message.
- After the reload and the relaunch, the unanswered question card is still pending in
  every client, and answering it in one client marks it **Answered** in all of them.

**Save:** a screenshot of each client after convergence, the turn id, and the DevTools HAR
of tab 2 (`$EV/REQ-134/tab2.har`).

**Pass:** all clients converge, and the pending question survives the reconnects.
**Fail:** a client shows a different state, a duplicate, or a lost card.

### REQ-135: keyboard, focus return and status announcements (Agent view)

**Needs:** the installed build, VoiceOver (`Cmd-F5`), and an Agent view conversation with
one finished lead turn that has a child.

**Steps:**

1. With VoiceOver on, use only the keyboard (Tab, Shift-Tab, Space or Return, Escape):
   1. Move from the sidebar to the conversation, then to the Threads sidebar.
   2. Open the Lead thread, then a child job row.
   3. Press **Open job in Dev: <role>**, then come back.
   4. Open and close Settings.
2. Start a turn and listen for the status changes (queued, running, completed).
3. In a second turn, press **Cancel job** on a child and listen for the outcome message.

**Expect:**

- Every control can be reached and has a spoken name.
- Closing a dialog returns focus to the control that opened it.
- Status changes and the cancel outcome are announced without moving focus.

**Save:** a screen recording with VoiceOver audio (`Cmd-Shift-5`, record with the
microphone on) and `result.md`, with one line per check.

**Pass:** no unreachable control, no unnamed control, no lost focus, no silent status
change. **Fail:** any of those.

**GAP:** `scripts/audit-a11y-dev-view.mjs` scans the Dev view, the chat workspace and
Settings on the served web app, not the Agent view Threads sidebar inside the packaged
app. So this row is manual only.

### REQ-136: contrast, zoom, reduced motion and colour-only status

**Needs:** the installed build. The automated pass runs on a served web app from the same
tag; see the header of `scripts/audit-a11y-dev-view.mjs` for how to boot it.

**Steps:**

1. Automated pass:

   ```sh
   bun "$ADEA/scripts/audit-a11y-dev-view.mjs" --base-url http://127.0.0.1:3123 \
     --artifact "$EV/REQ-136/axe-dev-view.json" | tee "$EV/REQ-136/axe.log"
   ```

2. In the installed app:
   1. Zoom to 200% (`Cmd-+` until 200%), then walk Agent view, Threads and the Dev
      handoff panel. Nothing should be cut off or overlap, and nothing should need
      horizontal scrolling.
   2. Turn on System Settings, Accessibility, Display, **Reduce motion**. Start a turn and
      open Virtual view: status pulses stop.
   3. Turn on **Increase contrast** and check that status badges keep their text labels.
      State must never be shown by colour alone.

**Expect:** axe reports no `serious` or `critical` violations, and the three manual checks
hold.

**Save:** `axe-dev-view.json`, `axe.log`, and screenshots at 200%, with Reduce motion on
and with Increase contrast on.

**Pass:** no serious or critical violation, and all manual checks hold. **Fail:**
otherwise. The audit exits 0 even when it finds violations, so read the JSON.

### REQ-153: Pi instrumentation (admission latency, approval age, duplicate suppression)

**GAP:** neither the device pi-host nor the desktop exposes these measurements. `main`
has only Dev resource metrics (`apps/desktop/shell/src/dev-runtime/resources/metrics.ts`),
which measure something else. The missing piece is pi-host instrumentation for admission
latency, pending-approval age and suppressed duplicate deliveries, exposed to the desktop.
It belongs to the Control Plane / Pi Durable owner.

**What can be recorded now:**

- During runbook steps 5 to 8, note in `result.md` the wall-clock time from
  **Start lead turn** to the running state, and the age of the question card when it is
  answered.
- Mark the row `PARTIAL (GAP REQ-153 instrumentation)`.

**Pass:** not possible until the instrumentation exists.

### REQ-174: migration report from real before and after data

**GAP:** the snapshot capture and comparator are library code with tests
(`packages/db/src/migration-snapshot-capture.ts`,
`packages/db/src/migration-snapshot-comparator.ts`). `main` has no command that captures
a snapshot of a deployed database before and after a release and writes the report. The
missing piece is a read-only capture-and-compare command in `packages/db`, to be run
around the release's migration step (checklist R5). It belongs to the M18 owner.

**What can be recorded now:**

- Run the DB-backed proofs on a disposable database and save the log:

  ```sh
  (cd "$ADEA/packages/db" && bun run test:integration) | tee "$EV/REQ-174/integration.log"
  ```

  It skips the capture proofs when Docker is unavailable. Docker must be running, and the
  log must show `migration-snapshot-capture` passing.

- Mark the row `PARTIAL (GAP REQ-174 report command)`.

### A03: private and group contexts of one persona stay apart

**Needs:** signed in; a second account added as a workspace member.

**Steps:**

1. In Octy's 1:1 conversation, send:
   `Remember this for this chat only: the code word is HERON-<4 random digits>.`
   Then run one lead turn on it (runbook step 5 buttons).
2. Press **+** (New conversation) in the Conversations sidebar. Create a group with you,
   the second member and the Octy agent. Run one lead turn there:
   `What code word did I give you?`
3. Ask the same question in a new 1:1 turn.

**Expect:**

- The group turn does not know the code word.
- The 1:1 turn does.
- The group's Threads sidebar shows no 1:1 turn, child or tool result.
- The second member, signed in elsewhere, cannot read the 1:1.

**Save:** screenshots of both answers, the two turn ids, and the second member's view.

**Pass:** no leak in either direction. **Fail:** the group answer contains the code word,
or a 1:1 artefact shows in the group.

### A12: one direct session from Dev view and Agent view

**Needs:** the installed build; a project in Dev view with one running harness session.

**Steps:**

1. In Agent view Threads, press **Open in Dev** on the lead turn, then
   **Open job in Dev: <role>** on its child.
2. In Dev view, open the same direct session as chat, then switch it to terminal and back.
3. Type a draft, switch views, and come back.

**Expect:**

- The heading and the runtime session id are the same in both views.
- The draft survives the switch.
- No second session appears in the Dev project list.
- A Pi session opened from Agent view is read-only (send and archive are refused).

**Save:** screenshots showing the session id in each view, and the Dev project's session
list before and after.

**Pass:** one session, same id, draft kept. **Fail:** a new session, a different id, or a
lost draft.

### A16: crash at admission, child send, outcome and publication

**Needs:** the OpenCode Go key added and MiMo 2.6 Flash selected (runbook steps 3 and 4) and the process commands from
"Find the pi-host process".

**Steps:** run four delegating turns (runbook step 5 prompt). In each one, kill pi-host at
a different point:

1. Right after **Start lead turn**, before the Threads sidebar shows the turn running.
2. As soon as the child job row appears (child send).
3. As soon as the child row reads `completed`, before the lead answers (outcome).
4. As soon as the lead's answer starts to appear in the conversation (publication).

After each kill, wait for pi-host to come back (`pgrep` shows a new pid), then reload the
conversation.

**Expect:** each turn ends once, either completed or in a typed failed or cancelled state,
never stuck running. There is exactly one lead answer and one child result per turn, even
after a further app relaunch.

**Save:** `pgrep` output before and after each kill (`pids.log`), the four turn ids, and a
screenshot of each turn's final state.

**Pass:** no duplicate, no loss, no stuck turn. **Fail:** any of those.

### A19: an approval pending across restart, expiry and changed input

**Needs:** a build with the lead question card (runbook step 8).

**Steps:**

1. Runbook step 8 prompt. When **The agent has a question** shows, quit the app,
   relaunch it, and reopen the Lead thread. The card is still pending. Answer it.
2. Expiry: runbook step 8's optional check (one-minute question, do not answer).
   Expected: **No longer waiting**, and the lead resumes.
3. Restart while waiting: repeat step 1, but kill pi-host instead of quitting the app.

**Expect:** the card survives both restarts, the answer is used once, and an expired card
cannot be answered.

**Save:** screenshots of each card state and the turn ids.

**Pass:** all three hold. **Fail:** a card is lost, answered twice, or answerable after it
expired.

**GAP:** no prompt on `main` reliably makes a lead _tool_ (governed effect) ask approval,
so the row is shown with the lead question. The approval-decision UI exists
(`packages/workspace-ui/src/lead-approval-decision.tsx`), but there is no documented way
to trigger a governed effect that needs approval. The CP owner should name one.

### A20: a crash after an external write, before the local receipt

**GAP:** the device pi-host lead on `main` has no tool with an external side effect that
the run can trigger and then observe. Its tools are child delegation and the lead
question. So "crash after the external write, before the local receipt" cannot be staged.
The missing piece is an external-effect tool, or a fault hook between effect and receipt,
in the pi-host. It belongs to the CP / Pi Durable owner.

**What can be recorded now:** A16 kill 3 (outcome boundary) is the nearest case. Point
`result.md` at A16 and mark the row `PARTIAL (GAP A20 external effect)`.

### A22: subscription quota exhausted, and the auth mode changes

**Needs:** a native harness CLI signed in with a subscription on the Mac. For example
Claude Code (`claude`) or Codex (`codex`). It must show as ready in Dev view, Agents.

**Steps:**

1. In Dev view, Agents, note the harness row as ready, and set it as the default.
2. Sign the CLI out in Terminal (`claude logout` or `codex logout`, whichever is used).
   Refresh the Agents pane.
3. Sign back in with the other auth mode (an API key instead of the subscription, or the
   reverse) and refresh again.

**Expect:**

- After the sign-out, the row reads **Authentication required**. It cannot be the default,
  and a new launch is refused with that reason. No other harness or account is used
  instead.
- After the sign-in, the row is ready again and shows the new auth mode.

**Save:** screenshots of the three states.

**Pass:** the above holds. **Fail:** a silent fallback, or a launch that starts while auth
is required.

**GAP:** quota exhaustion cannot be forced. Record it only if the subscription is
genuinely exhausted during the run. Otherwise mark `PARTIAL (GAP A22 quota)`.

### A24: slow stream, two tabs, and reconnect during a deployment

**Needs:** REQ-134 set up, and Railway CLI access (checklist P8).

**Steps:**

1. Start a long delegating turn: "Write a 1500-word report on …", as in runbook step 10a.
2. While it streams, with tab 2 throttled as in REQ-134, redeploy the control API:

   ```sh
   railway redeploy --service control-api --environment production | tee "$EV/A24/redeploy.log"
   ```

3. Keep both tabs and the phone open until the deployment is live, then reload tab 1.

**Expect:**

- The turn keeps running on the desktop.
- Remote clients show a reconnecting state, then resync to the same transcript, with no
  duplicate or missing messages.

**Save:** `redeploy.log`, screenshots before, during and after, and the turn id.

**Pass:** all clients end on the same transcript. **Fail:** divergence, a duplicate, or a
stuck reconnect.

### A25: screen reader, keyboard, zoom and reduced motion

Run REQ-135 and REQ-136, then add the Dev view session handoff panel:

1. With VoiceOver, Tab to **Cancel job: <role>** under Child delegations.
2. Check that a disabled control reads its reason (for example "This job is completed;
   there is nothing to cancel.").
3. Check that the outcome line is announced.

**Save:** the VoiceOver recording. **Pass or fail:** as REQ-135 and REQ-136.

### A29: pinned work after a pi-host version change

**Needs:** two dev builds from `main` whose `pi-host-pin.json` name different releases.
Check each with `bun scripts/live-run-build-check.mjs <tag>`.

**Steps:**

1. On build N, start a delegating turn and ask a lead question (runbook step 8). Leave the
   question pending.
2. Install build N+1 over it (the installer, or the app's update prompt) and relaunch.
3. Check `pgrep -fl 'pi-host/pi-host.js'` and the new tag's pin.

**Expect:** the pending turn is either answerable and finishes once, or ends in a typed,
visible state. It is never silently lost or re-run, and it never runs on the old bundle.

**Save:** both build-check JSON lines, screenshots before and after, and the turn id.

**Pass:** the above holds. **Fail:** a lost or duplicated turn, or the old bundle running.

**GAP if blocked:** there are not yet two builds on `main` with different pins. Record
`BLOCKED (one pin on main)`.

### A32: the remaining workflows pass on the candidate

**Steps:**

```sh
bun "$ADEA/apps/desktop/shell/scripts/packaged-owner-journey.ts" --app-bundle "$APP" \
  --artifact "$EV/A32/owner-journey.json" | tee "$EV/A32/owner-journey.log"
(cd "$ADEA" && bun run test:packaged) | tee "$EV/A32/packaged.log"
```

Then, in the app, open the lead conversation and scroll to the oldest turns. Turns from
before the upgrade still open, and their Threads still list their children.

**Expect:** both lanes exit 0, and the historical turns are readable.

**Save:** both logs, `owner-journey.json`, the files under `$ADEA/artifacts/packaged/`,
and a screenshot of an old turn.

**Pass:** the lanes pass and the history reads. **Fail:** otherwise.

`test:packaged` builds its own bundle from `$ADEA` at `$TAG` rather than using the
installed one. That is acceptable only because `$ADEA` is at the candidate tag.

### L32: portable export and import round trip (#1226, #1182)

**Needs:** signed in (the export is served by the workspace API and needs a member); a
workspace with a 1:1, a group, one archived conversation, and the canary string from
checklist L12 in one message.

**Steps:**

1. Workspace settings, **General**, **Backup**, **Export workspace**: **Export…**, read
   the **Included** and **Not included** lists, then **Download export**.
   Expected: "Downloaded workspace-….portable.json (… records)."
2. Check the file:

   ```sh
   F="$(ls -t "$HOME/Downloads"/*.portable.json | head -1)"
   cp "$F" "$EV/L32/export.portable.json"
   grep -c 'sk-' "$F"                     # expect 0: no provider key
   grep -c 'com.adea.desktop' "$F"        # expect 0: no keychain reference
   grep -c "<archived conversation title>" "$F"   # expect 0: archived excluded
   grep -c "$CANARY" "$F"                 # CANARY is the L04 string; 1 or more, since you can read it
   ```

3. Sign in as the second member, who is not in one private conversation, and export the
   same workspace. `grep -c "<private conversation title>"` on that file must be 0.
4. Back as yourself: **Restore from export**, **Choose export file…**, pick the file, read
   **What happens**, then **Restore workspace**. Open the new workspace.
5. Restore the same file a second time.

**Expect:**

- The restored workspace has the conversations and messages you could read, and you are
  its owner.
- Members, keys, device state and archived items are absent.
- The second restore changes nothing ("If this workspace already exists here, nothing is
  restored and nothing changes.").

**Save:** both export files (grep counts only, not their contents, go in `result.md`), and
screenshots of the review, the result, the restored workspace and the second restore.

**Pass:** every grep matches its expectation, the restore matches the lists, and the
second restore is a no-op. **Fail:** any credential, archived item or other member's
private conversation in an export, or a duplicate restore.
