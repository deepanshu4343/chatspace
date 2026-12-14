# Neon PostgreSQL migration audit

Status: core account, friends, and messaging paths have been ported on the isolated `neon-migration-prep` branch. Production/default branch and Render deployment have not been changed.

## Completed on this branch

- PostgreSQL pool, transaction helper, and idempotent schema baseline.
- PostgreSQL user repository and authentication router (`auth-postgres.js`).
- Shared email/phone account support: up to three accounts per email and normalized phone; usernames remain case-insensitively unique. Login checks candidate password hashes to select the intended account.
- Signup and verified email changes serialize limit checks with PostgreSQL advisory locks; Google sign-in also respects the email limit.
- New email signup verification uses Email59 managed one-time codes (`/v1/verify/start` and `/v1/verify/check`) rather than clickable verification URLs. The API stores the provider verification ID and expiry, validates six-digit codes, and clears the verification state after successful use. Incorrect-code attempts are serialized per account and capped at five within a 15-minute window, followed by a persistent 15-minute lockout; successful verification clears the counters.
- Pending signup accounts can request a replacement verification code. Resends are serialized with a row lock and limited to one request every 30 seconds and five requests per hour; a new code replaces the previous provider verification ID. The signup migration stores resend timestamps and count persistently.
- Username reservations are serialized across signup, Google account creation, and username changes, so simultaneous requests receive a clean conflict instead of relying only on a database uniqueness error.
- Password-reset flow does not reset an arbitrary account when an email is shared.
- PostgreSQL contact repository and HTTP endpoints for listing, adding, updating, removing, and locking chats.
- PostgreSQL private-message repository and Socket.IO handlers for send/history/edit/delete/reactions/read receipts/pinning/typing.
- PostgreSQL public/general chat history repository and persistent general chat handlers.
- Server startup now runs `initializeDatabase()` before listening and fails closed if the Neon schema cannot be initialized.
- PostgreSQL Reels and Stories route module added at `routes/reels-postgres.js` and mounted by the new server, including feed, publish/upload, reactions, comments, follows, creator analytics, moderation, copyright claims, story listing/upload/views/deletion.
- Owner-only moderation routes now fail closed unless `OWNER_USER_ID` is configured to the immutable PostgreSQL `users.id`; a public username can no longer grant owner access.
- Long-form video schema and APIs are now included on the migration branch: videos, channel subscriptions, unique views, comments, visibility controls, Cloudinary chunked upload, and creator-owned deletion/settings. The `/videos` page provides search, category filters, watch playback, comments, upload, and channel discovery.
- Reel upload now rejects missing/invalid provider duration metadata, enforces the 90-second limit, removes temporary files, and attempts to delete an uploaded Cloudinary asset if database persistence fails.
- Reels/Stories route module is included in the JavaScript syntax-check script.
- Mutual contact removal now removes both sides and associated chat-lock PIN records in one transaction.
- A read-only Neon schema verifier is available with `npm run verify:neon-schema`; it checks required tables/columns, including the existing `chat_sessions` table, without changing data.
- GitHub Actions syntax/dependency checks passed repeatedly. Disposable PostgreSQL tests passed schema migration idempotence, legacy INTEGER-to-BOOLEAN conversion, chat_sessions preservation, repository operations, two-account login/session and friends APIs, Socket.IO private-message/history delivery, and login with shared email/phone identifiers on the current multi-account branch head. Migration tests also verify legacy unique email/phone indexes are removed while case-insensitive username uniqueness remains.
- Email verification integration tests use a test-only Email59 simulator to confirm signup, immediate resend throttling, successful resend, rejection of incorrect codes, persistent lockout after five failed attempts, acceptance after the lockout window, acceptance of a valid code, and rejection of code replay. This does not verify the real Email59 account, API key, delivery, or mailbox experience.
- PostgreSQL creator-follow reel counts are normalized to numbers.

## Remaining rollout checks

1. Run `npm run verify:neon-schema` against the actual target Neon branch. The verifier checks required columns, unique indexes used by `ON CONFLICT`, the Reel flag data types, and the existing `chat_sessions` table; it does not change data.
2. Run a manual two-account browser test against the target Neon database (two separate browser profiles) to confirm the Friends UI, chat history, and live delivery match the automated tests.
3. Configure `OWNER_USER_ID` to the real owner's PostgreSQL user ID before enabling owner moderation routes; without it, owner-only routes intentionally return 403.
5. Configure Cloudinary and validate a real upload in staging; do not treat mocked API tests as proof of external media delivery.
6. Confirm Render environment variables and deployment behavior without exposing secrets. The target service has not been changed.
5. Decide how to handle existing accounts: the previous SQLite users/messages backup has not been found. The automated tests use disposable accounts and do not recover old data.
6. The old `auth.js` and `reels.js` files still contain SQLite implementations. The new server does not import them; keep them isolated until rollback is no longer needed, then remove the legacy files and unused SQLite dependency in a separate cleanup.

## Data safety

The production branch and Render startup are unchanged. Do not claim old account or chat data is recoverable; no SQLite backup has been identified. Do not create replacement users or destructive tables as part of this branch. Preserve the existing Neon `chat_sessions` table.

## Rollout gate

Do not merge or deploy this branch until the actual Neon schema verifier and manual two-account browser test pass, Render configuration is checked, and the old-account re-registration/data-loss decision is explicit. Automated disposable-PostgreSQL tests are passing, but they do not prove the live Neon branch is identical.
