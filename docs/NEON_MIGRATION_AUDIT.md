# Neon PostgreSQL migration audit

Status: core account, friends, and messaging paths have been ported on the isolated `neon-migration-prep` branch. Production/default branch and Render deployment have not been changed.

## Completed on this branch

- PostgreSQL pool, transaction helper, and idempotent schema baseline.
- PostgreSQL user repository and authentication router (`auth-postgres.js`).
- PostgreSQL contact repository and HTTP endpoints for listing, adding, updating, removing, and locking chats.
- PostgreSQL private-message repository and Socket.IO handlers for send/history/edit/delete/reactions/read receipts/pinning/typing.
- PostgreSQL public/general chat history repository and persistent general chat handlers.
- Server startup now runs `initializeDatabase()` before listening and fails closed if the Neon schema cannot be initialized.
- PostgreSQL Reels and Stories route module added at `routes/reels-postgres.js` and mounted by the new server, including feed, publish/upload, reactions, comments, follows, creator analytics, moderation, copyright claims, story listing/upload/views/deletion.
- Reels/Stories route module is included in the JavaScript syntax-check script.
- Mutual contact removal now removes both sides and associated chat-lock PIN records in one transaction.
- A read-only Neon schema verifier is available with `npm run verify:neon-schema`; it checks required tables/columns, including the existing `chat_sessions` table, without changing data.
- GitHub Actions syntax/dependency check passed on commit `7e9a2a57e125896934d48b562a9bf8e4aca3c032`.
- PostgreSQL creator-follow reel counts are normalized to numbers.

## Important remaining work

1. Reels and Stories are mounted through the PostgreSQL route module, but route behavior still needs automated and browser integration tests.
2. The old `auth.js` and `reels.js` files still contain SQLite implementations. The new server does not import them, but they should be clearly marked legacy or removed only after checking every other import and frontend dependency.
3. Run `npm run verify:neon-schema` against the target Neon branch, then run integration tests against a disposable Neon database for signup/login/session persistence, username search, mutual contact creation/removal, private-message delivery/history, reactions, receipts, and chat locks.
4. Verify the exact existing Neon schema, especially manually-created tables and constraints, against every repository query.
5. Run a two-account browser test (both accounts logged in from separate browser profiles) before production cutover.
6. Confirm Render environment variables and deployment behavior without exposing secrets. Do not change the live service until all preceding checks pass.

## Data safety

The production branch and Render startup are unchanged. Do not claim old account or chat data is recoverable; no SQLite backup has been identified. Do not create replacement users or destructive tables as part of this branch. Preserve the existing Neon `chat_sessions` table.

## Rollout gate

Do not merge or deploy this branch until Reels/Stories are integrated, schema compatibility is confirmed, and disposable-database plus two-account end-to-end tests pass. Syntax checks alone are not production readiness.
