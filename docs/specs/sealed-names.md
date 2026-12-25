# Spec: sealed names

In a signed-in workspace, the person's devices seal the short texts that say what the work is about,
so Adea stores them and cannot read them. Message bodies are sealed the same way; see
[local content authority](local-content.md#group-conversations-and-the-workspace-content-key-388).

## What is sealed

| Field              | Text                                                            | Bound to     |
| ------------------ | --------------------------------------------------------------- | ------------ |
| `channel-title`    | A conversation's title                                          | Conversation |
| `task-title`       | A Task's title                                                  | Task         |
| `task-objective`   | A Task's objective                                              | Task         |
| `task-follow-up`   | The title of a Task's scheduled check                           | Task         |
| `artifact-name`    | An artifact's file name                                         | Artifact     |
| `artifact-details` | What an artifact says of where it came from, as one JSON object | Artifact     |

Still readable by Adea: project, workspace and Agent names, an Agent's role and model, the references
a Task links, file types and sizes, states, times and who did what. So are the main conversation of a
project (its title is the project's name), names written before the workspace began to seal them, and
the titles of jobs a lead starts on a machine that does not seal them yet (below).

## Format

A sealed text stands in the column that would hold the readable one:

    adea-sealed:1:<field>:<record id>:<content key version>:<nonce>:<ciphertext>

It is sealed with `sealContent` of `@adea-ai/runtime-gateway-protocol/content-key` (AES-256-GCM with a
random nonce) under the workspace content key. The associated data binds the workspace, the record and
the field, so a text moved to another record or field does not open. There is no cryptography of its
own here. The creator chooses the record's id, because the text is bound to it before the record exists.

Adea checks the shape, the length, the field and the record id (`storableText`), and refuses a readable
text that starts with the prefix. It cannot check the words, so the client applies the length limits.

## When a workspace seals

`GET relay/keyring?approvers=1` answers `sealedNames: true` once every live machine in the verified
keyring runs `SEALED_NAMES_MINIMUM_SOFTWARE_VERSION` or later. A machine with an unknown version counts
as too old. A workspace without a keyring has no key, so its names stay readable.

- "Not yet" is asked again after five minutes. "Yes" is kept on the device, also through a restart, and
  so is a sealed name seen while the device holds the workspace's key: a later "no" from Adea does not
  make that device write readable names again.
- `sealedNames: null` says Adea cannot tell now: a read failed, or the stored keyring did not verify.
  Then, and when the question fails, the write fails. It never falls back to a readable name.
- Adea refuses to replace a sealed title or objective with a readable one, as a version conflict, so
  an older app cannot save the placeholder it was shown.
- A session that holds no content key cannot name anything in a workspace that seals. It has to be
  approved first, as for sending a message.

Adea answers that question, so a dishonest server could delay the start. It cannot open what is sealed.

## Reading

The client opens sealed texts in each answer (`openSealedTexts`). A text it cannot open becomes a
placeholder such as "Private task", and its record is marked `unopened`. Nothing may save that
placeholder, and no machine starts work from an `unopened` Task. When a key arrives, the lists that
hold `unopened` records are read again.

A client asks for sealed texts with `Accept: application/json;adea-sealed-text=1`. One that does not,
such as an older app, gets placeholders in their place. The server refuses to start a sealed Task for
such a client, because it would give an agent the placeholder as its objective.

Server search and the account summary leave sealed texts out. The app searches the names it has opened.

A portable export carries sealed texts as stored. They open again only in the workspace they came from,
on a device that holds its key. The import refuses a text sealed for another record.

## Jobs a lead starts

A lead's child jobs become Tasks, and their titles come from the machine in an answer that Adea reads
to check the machine's signature. So the client asks for them apart: when names are sealed and the
machine advertises `leadJobTitles` in `GET /v1/device`, the request carries `sealTitles: true`. The
answer's jobs then have no title, and `jobTitles` holds all of them in one seal (field `job-titles`,
bound to the message that started the turn). A machine that cannot seal them fails the request.

The client opens that seal, shows the titles, and seals each one again for the job's Task. It knows
the Task's id beforehand: Adea derives it from the workspace and the delegation (`leadJobTaskId`).
Adea keeps a title only if it is sealed for that Task. A Task whose title has not arrived is named
after its role. Any other machine is asked as before, and its titles stay readable.

## Retries

The same words seal differently each time, so an idempotency hash counts a sealed text only as "a
sealed text of this field" (`hashSealedPayload`). The key says that it is the same request.

## Pinned by

- `packages/types/tests/sealed-text.test.ts`
- `packages/api-client/tests/unit/sealed-names.test.ts`
- `packages/db/tests/unit/sealed-text.test.ts`, `packages/db/tests/integration/sealed-names.test.ts`
- `packages/db/tests/integration/lead-job-tasks.test.ts` and
  `packages/api-client/tests/unit/relay-lead-turn-polls.test.ts` (jobs a lead starts)
- `apps/web/test/pi-device-relay-primary.test.ts` (when a workspace seals)
- `apps/web/test/remote-names.test.ts` (a phone's pages)
