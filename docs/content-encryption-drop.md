# Dropping plaintext message bodies

Migration `0073_drop_message_body_text` removes `app.messages.body_text`, the last place Adea
could hold a chat body as text, and the re-seal ledger `app.workspace_content_migrations`.

Existing plaintext is deleted, not migrated. Andrew approved this on 2026-11-01 ("1810's
encryption change is allowed to delete existing data. there is no important data to migrate
anyways"). Nothing re-seals old rows and the migration refuses nothing.

## What the migration does

Inside one transaction it locks `app.messages`, then marks every message deleted whose body is
still text and that has no sealed body, content ref or status (`deleted_at = now()`, `version + 1`).
The row stays, so replies, read state, lead turns and receipts that point at it keep their foreign
keys. Then it drops the column, the unsealed-body index and the ledger, and rebuilds the body check
without `body_text`.

## Release batch

No pre-check is needed. Apply 0073 with the release; clients open sealed bodies on their own
devices and see the converted messages as deleted. Dead tuples of the dropped column stay in
Postgres storage until vacuum rewrites them; run `VACUUM FULL app.messages` if the old text must
also leave the disk.
