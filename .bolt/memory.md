# Project memory

## Product intent & audience

- **ChatSpace** — Node.js real-time social platform (Express 5 + Socket.IO), six server-rendered HTML pages: auth, chat, stories, reels, Creator Studio login + dashboard.
- Existing features (all to be preserved): email/password auth with email verification (email59.com), Google Sign-In, password reset, username/recovery-email management; private chat with edit/delete/reply/reactions/read receipts/pinning, chat PIN lock, contacts (archive/pin); general chat (capped at 200 messages, JSON-file-backed); stories (24h expiry, Cloudinary); reels (Cloudinary video, likes/dislikes/saves/views/comments/reports/copyright claims, interest-based feed, follows); Creator Studio analytics; owner-only moderation.
- **Goal: ChatSpace 2.0** — professional social platform inspired by Snapchat, Instagram, YouTube. User mandates: audit-first workflow, no blind rewrites, no feature deletion, no deployment or pushing to the original GitHub repo, approval required before major implementation. Explicit: do not delete/replace/migrate/overwrite the existing database; do not publish yet.

## Brand personality & voice

- Recognizable ChatSpace identity must be preserved while upgrading to a premium, professional standard.
- Codebase has mixed Hinglish/English error messages; user-facing copy should be unified.

## Visual design & UX direction

- De facto identity: dark navy + mint/purple accents, inconsistent across pages (auth page purple-then-mint; reels drifts TikTok- → YouTube-style). Target: one unified dark-navy + mint design language across all six pages.
- Each page has its own self-contained stylesheet with stacked conflicting "redesigns" — consolidate into a shared design system.
- Inter font referenced but never loaded — must actually be loaded.
- Known dead/broken UI to fix (Phase 2 scope): nonfunctional theme toggle (chat), dead light-theme toggle, stories button targeting a nonexistent element, unreachable stories page, ~9 Camera Studio buttons with no handlers, hardcoded fake demo stories in the real story list, browser `alert`-style popups for reports/copyright/message actions (replace with proper dialogs).

## Decisions, constraints & rationale

- **Phase 1 in progress** (user approved). Strict requirements: inspect existing databases before choosing; no automatic Supabase migration; preserve all data; verified backups before migration; test on a separate dev database; fix local startup without removing features; security improvements (rate limiting, CSRF where appropriate, secure sessions, proper admin authorization); test auth, chat persistence, and DB connections; GitHub repo untouched; no publish/deploy without approval; report changes and test results.
- **Neon inspection done:** no Neon connection string, `DATABASE_URL`, or Neon packages exist in the workspace. If the user has Neon via Render, it's outside this workspace — user asked to be able to confirm; assistant offered to check Render env if user verifies there's no Neon string there.
- **Schema only, no data:** 23 empty tables created in the project's pre-existing (previously empty) Supabase Postgres — users, sessions, private messages, reactions, receipts, pins, contacts, chat locks, reels + interactions, follows, reports, copyright claims, stories, story views, general-messages. RLS enabled; least-privilege role `chatspace_app` created. **Zero data migrated**; `users.db` (SQLite) remains the live database.
- **General-chat JSON file is missing in this workspace copy** — no `messages.json` history existed to migrate.
- **Local startup re-fixed after sandbox reset:** the SQLite native driver rebuild does not persist across Bolt sandbox resets — may need rebuilding again each session. Zero application code changes.
- **Tests passing:** syntax check, server boot, home page 200, chat/reels 401 unauthenticated, Creator Studio login 200 + dashboard 302 redirect, login API rejects bad credentials.
- **Blocker — Supabase access:** the project's Supabase rejects custom login roles over direct Postgres/pooler connections from this environment (only Bolt-managed credentials accepted; tested across pooler regions). Two cutover options presented, awaiting user choice: (a) route the app through Supabase's supported REST/service-key API instead of direct Postgres, or (b) keep SQLite locally and defer cutover.
- **Nothing deployed:** no hosting configured, no pushes, GitHub untouched, no live URL. Supabase project is included with the Bolt subscription; free-tier limits (~500 MB DB, ~1 GB file storage) are ample at current scale.
- Security rule: replace hardcoded owner username with a secure admin flag via env; never store or echo PINs, tokens, or credentials in memory or code.
- No test suite exists beyond a syntax check; automated tests are Phase 4.
- Later phases (proposal, not started): Phase 2 unified premium design system; Phase 3 social upgrades (polished reels player, full-screen story viewer, chat presence/typing/unread badges, user profiles, simplified camera capture flow); Phase 4 automated tests, build pipeline, deployment readiness.

## Open questions & assumptions

- Which Supabase cutover path does the user want: REST/service-key API vs. deferring cutover and staying on SQLite?
- Is there actually a Neon database attached to the user's Render deployment? Needs user-side confirmation; workspace shows none.
- Assumed Supabase eventually replaces SQLite; SQLite fallback may be dropped after successful cutover.
- Cloudinary/env keys (uploads, email, Google OAuth) are not configured in this workspace — verify before media features; Supabase Storage not set up.
- Camera feature scope (full Studio vs. simplified photo→story capture) not yet confirmed.
- Awaiting user confirmation before continuing Phase 1 (cutover path, then backup + migration + verification).