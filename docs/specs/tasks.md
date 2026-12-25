# Tasks

A **Task** is the one record for a piece of agent work. The board, Agent view's Tasks sidebar, Home,
the inline job block in a conversation and Octy's phone and web Tasks pages all read it.

## Words

| Word         | Means                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------- |
| Task         | One piece of work: `TaskSummary`, `/v1/workspaces/<id>/tasks`, the `tasks` table.             |
| Job          | A Task the lead spun off from a conversation (`task.job`); it has no conversation of its own. |
| Conversation | Where people and agents write: `ChannelSummary`. A Task may have one.                         |
| Session      | One agent run on a machine. A Task may have several; a session need not belong to a Task.     |
| Thread       | Only a message's replies (`threadRootMessageId`), or another product's own word.              |

"Thread" was the first name of a Task (until v0.167). It stays where it means something else:
message replies, GitHub and GitLab review threads, operating system threads, and what a harness calls
its own conversation inside its adapter. The `adea:thread-title:v1` setting names Dev sessions from
their first message, so it is about sessions, not Tasks.

## One projection

`packages/workspace-ui/src/task-overview-model.ts` turns a Task and its latest lead turn into a status
(Needs input, Ready for review, Working, On hold, Resolved), a one-line update and an order. No view
words a Task's state itself, and none shows a status another system reported. `TaskOverviewRow` draws a
row and `TaskOverviewDetail` the open Task.

## Compatibility with the old name

Database ids, access rules and history never changed: the rename kept the `tasks` table and its ids.
What is left reads a value saved under the old name on one device, and writes only the new one:

| Old key                       | Read by                    |
| ----------------------------- | -------------------------- |
| `adea:agent-threads-open:v1`  | `workspace-navigation.tsx` |
| `adea:agent-threads-width`    | `agent-tasks-width.ts`     |
| `adea.threads-model-pin.<id>` | `subtasks-model-pin.ts`    |

Remove all three in v0.180. By then a device that has not opened ADEA since v0.166 falls back to the
defaults (sidebar open, default width, workspace model), and loses nothing else.
