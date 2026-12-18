# SQLite-to-Neon import readiness

Status: **not ready to import or switch production traffic**.

## What exists today

- The live application has a protected SQLite snapshot exporter at `/_ops/sqlite-backup`.
- The exporter returns a versioned `chatspace-sqlite-export-v2` JSON document with schema definitions, table names, and row data.
- The isolated Neon branch contains PostgreSQL schema and repository code for users, contacts, messages, Reels, Stories, and related records.
- Automated tests use disposable PostgreSQL data. They do not import a real ChatSpace SQLite snapshot.

## What is still missing

There is currently **no reviewed SQLite-v2-to-Neon import script** in this repository. Do not treat the backup exporter as an importer.

A safe importer must be designed against a real, non-empty backup from the deployed app. In particular, it must:

1. Validate the export format and required top-level fields before opening a database transaction.
2. Verify that the source schema and every table/column used by the importer match the expected legacy schema. Unknown or missing columns must stop the import rather than be silently discarded.
3. Map legacy IDs and foreign-key references consistently across users, contacts, messages, reactions, receipts, pins, Reels, comments, follows, stories, and views.
4. Preserve timestamps, account identifiers, password hashes, and nullable fields without changing their meaning.
5. Exclude the separately managed `chat_sessions` table from the application-data import; production session storage is already configured separately.
6. Use a transaction or a resumable staging strategy with an explicit import ledger. Re-running an import must not duplicate records.
7. Validate row counts, uniqueness constraints, foreign keys, and representative records after import. Report per-table source/imported counts and every rejected row.
8. Run first against a disposable Neon branch, then perform a two-account browser test before any production cutover.

## Current data limitation

The backup snapshot previously inspected during this project contained the application table definitions but zero rows in the user, contact, message, Reel, and Story tables. It therefore cannot be used to prove a successful recovery of old accounts or conversations. A currently accessible backup with real records is required before writing and validating the mapping.

## Release gate

- Do not merge the Neon migration branch or switch Render to it based only on CI.
- Do not truncate, drop, or overwrite existing Neon data during import development.
- Keep the SQLite exporter available until the imported data is reconciled and the rollback plan is tested.
- If no non-empty source backup exists, make the fresh-account/re-registration decision explicit before cutover.
