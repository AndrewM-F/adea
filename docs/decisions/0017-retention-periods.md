# ADR 0017: Retention periods for general release

- Status: Accepted
- Date: 2026-10-30
- Scope: The retention periods and hold rule used by the retention gate
  (`packages/db/src/retention-policy.ts`, #1221). This does not schedule any
  cleanup, add an executor, or change what the gate requires before deletion
  may be reported complete.

## Decision

| Category             | Period  | Why                                                           |
| -------------------- | ------- | ------------------------------------------------------------- |
| `messages`           | 30 days | Conversation content, kept long enough to resume and review.  |
| `contexts`           | 30 days | Follows the messages they were assembled from.                |
| `receipts`           | 90 days | Billing, dispute and reconciliation evidence.                 |
| `logs`               | 90 days | Incident and security investigation.                          |
| `backups`            | 35 days | One monthly cycle plus margin; removed only by backup expiry. |
| `native_transcripts` | unset   | Lives on the user's device and is owned by the user.          |
| `artifacts`          | unset   | User work product that may be shared with other scopes.       |
| `memory`             | unset   | Curated by the user; removed only when the user removes it.   |

- `APPROVED_RETENTION_PERIODS` is this table. An unset period keeps refusing
  deletion by period (`policy_unset`), so user-owned data is never aged out.
- An active hold, including a legal hold, refuses deletion before any period is
  read. It overrides every period until it is released.
- Periods run from the owning domain's anchor. Deletion still needs current
  authorization, no active reference, closed reconciliation, and trusted delete
  and read-check receipts for every required coverage before it is complete.

## Consequences

- Callers that apply these periods pass `APPROVED_RETENTION_PERIODS`. The
  composition default stays `UNSET_RETENTION_PERIODS`, so no path starts
  deleting because a caller forgot to choose.
- Changing a period is a new decision record and a change to the constant and
  its test (`packages/db/tests/unit/retention-approved-periods.test.ts`).
