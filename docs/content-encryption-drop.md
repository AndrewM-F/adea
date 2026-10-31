# Dropping plaintext message bodies

Migration `0073_drop_message_body_text` removes `app.messages.body_text`, the last place Adea
could hold a chat body as text, and the re-seal ledger `app.workspace_content_migrations`. The
drop deletes data, so it runs only after every body has been sealed.

## Before the release that carries 0073

1. Ship the release with `0071_content_migration` first, and let each workspace's primary
   desktop run it: signed in, online, with its content key published. The re-seal job seals each
   text body for its message id and clears the text.
2. Run these read-only checks against production:

   ```sql
   -- Must be 0: rows whose body is still text.
   select count(*) as plaintext_rows from app.messages where body_text is not null;

   -- Workspaces that still hold text, with how many rows, for the report.
   select workspace_id, count(*) as plaintext_rows
   from app.messages
   where body_text is not null
   group by workspace_id
   order by plaintext_rows desc;
   ```

3. If `plaintext_rows` is not 0, **stop**. Do not release 0073. Report the per-workspace
   counts, and leave the re-seal to finish on those workspaces' primary desktops.
4. Only when it is 0, release 0073.

## The migration's own guard

0073 repeats the check inside its transaction. It locks `app.messages`, counts rows whose body is
still text, and raises `messages.body_text still holds N unsealed rows` without changing anything
if the count is not 0. A failed release therefore leaves the schema and every row as they were.
