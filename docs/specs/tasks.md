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

## A job's state

Adea records where a job stands when its lead turn's jobs are read. A job can outlive its turn, so the
Tasks sidebar, Home and Octy read the live turns and also the turn of each job still under way
(`turnsOfOpenJobs`): a job that asks something shows Needs input with its conversation closed.

In the Tasks sidebar a Task or job that waits on the person says what is asked (`task-asks.ts`). The
question is conversation content, so the server never has it: the app reads it from the machine that
runs the turn and keeps it in memory. When that machine is out of reach the row says "Waiting on you".

## Who a Task is listed to

A Task in a project follows the project (ADR 0012). A Task the lead recorded is also listed only to
the people who can see the conversation that asked for it, from the point they joined it when it is a
group; a workspace role does not open someone's chat, so it does not list the chat's Tasks. Naming
another conversation on the Task does not change who reads it, and an archived conversation keeps its
people. A Task a person made is listed to the workspace, whatever conversation it names.

`visibleTaskRowCondition` in `packages/db/src/project-access.ts` is that rule as one SQL condition. The
list, one Task, search, live events, artifacts, the portable export and every write by id use it, and
someone it leaves out is answered "Task unavailable", as for a missing Task. A dependency the reader
cannot see keeps its id, so the Task still waits for it; its title and state are not said.

## Words Adea cannot read

In a workspace that seals its names, a Task's title, objective and checks reach Adea sealed; see
[sealed names](sealed-names.md). A Task this device cannot open is marked `unopened`: it is shown with
a placeholder, and no machine starts it.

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
