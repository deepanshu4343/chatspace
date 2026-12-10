# Neon PostgreSQL migration audit

Status: core account, friends, and messaging paths have been ported on the isolated `neon-migration-prep` branch. Production/default branch and Render deployment have not been changed.

## Completed on this branch

- PostgreSQL pool, transaction helper, and idempotent schema baseline.
- PostgreSQL user repository and authentication router (`auth-postgres.js`).
- PostgreSQL contact repository and HTTP endpoints for listing, adding, updating, removing, and locking chats.
- PostgreSQL private-message repository and Socket.IO handlers for send/history/edit/delete/reactions/read receipts/pinning/typing.
- PostgreSQL public/general chat history repository and persistent general chat handlers.
- Server startup now runs `initializeDatabase()` before listening and fails closed if the Neon schema cannot be initialized.
- GitHub Actions syntax/dependency checks passed for commit `0eebf53f5b47b55675bde0e0fd1de609379d7fef`.

## Important remaining work

1. Reels and Stories routes are not yet mounted on the new PostgreSQL server. Their PostgreSQL repositories exist, but route-level integration and behavior checks remain.
2. The old `auth.js` and `reels.js` files still contain SQLite implementations and must be retired or clearly isolated once their PostgreSQL replacements are complete.
3. Run integration tests against a disposable Neon database for signup/login/session persistence, username search, mutual contact creation, private-message delivery/history, reactions, receipts, and chat locks.
4. Verify the exact existing Neon schema, especially manually-created tables and constraints, against every repository query.
5. Run a two-account browser test (both accounts logged in from separate browser profiles) before production cutover.
6. Confirm Render environment variables and deployment behavior without exposing secrets. Do not change the live service until all preceding checks pass.

## Data safety

The production branch and Render startup are unchanged. Do not claim old account or chat data is recoverable; no SQLite backup has been identified. Do not create replacement users or destructive tables as part of this branch. Preserve the existing Neon `chat_sessions` table.

## Rollout gate

Do not merge or deploy this branch until Reels/Stories are integrated, schema compatibility is confirmed, and disposable-database plus two-account end-to-end tests pass. Syntax checks alone are not production readiness.
