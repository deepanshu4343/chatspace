# Project memory

## Product intent & audience

- **ChatSpace** — Node.js real-time social platform (Express 5 + Socket.IO), six server-rendered HTML pages: auth, chat, stories, reels, Creator Studio login + dashboard.
- Existing features (all to be preserved): email/password auth with email verification (email59.com), Google Sign-In, password reset, username/recovery-email management; private chat with edit/delete/reply/reactions/read receipts/pinning, chat PIN lock, contacts (archive/pin); general chat (capped at 200 messages, currently JSON-file-backed); stories (24h expiry, Cloudinary); reels (Cloudinary video, likes/dislikes/saves/views/comments/reports/copyright claims, interest-based feed, follows); Creator Studio analytics; owner-only moderation.
- **Goal: ChatSpace 2.0** — professional social platform inspired by Snapchat, Instagram, YouTube. User mandates: audit-first workflow, no blind rewrites, no feature deletion, no deployment or pushing to the original GitHub repo, approval required before major implementation.

## Brand personality & voice

- Recognizable ChatSpace identity must be preserved while upgrading to a premium, professional standard.
- Codebase has mixed Hinglish/English error messages; user-facing copy should be unified.

## Visual design & UX direction

- De facto identity: dark navy + mint/purple accents, inconsistent across pages (auth page purple-then-mint; reels drifts TikTok- → YouTube-style). Target: one unified dark-navy + mint design language across all six pages.
- Each page has its own self-contained stylesheet with stacked conflicting "redesigns" — consolidate into a shared design system.
- Inter font referenced but never loaded — must actually be loaded.
- Known dead/broken UI to fix (Phase 2 scope): nonfunctional theme toggle (chat), dead light-theme toggle, stories button targeting a nonexistent element, unreachable stories page, ~9 Camera Studio buttons with no handlers, hardcoded fake demo stories in the real story list, browser `alert`-style popups for reports/copyright/message actions (replace with proper dialogs).

## Decisions, constraints & rationale

- **Phase 1 in progress** (user approved). Strict requirements: inspect existing Neon PostgreSQL before choosing a database; no automatic Supabase migration; preserve all data; verified backups before migration; test on a separate dev database; fix local startup without removing features; security improvements (rate limiting, CSRF where appropriate, secure sessions, proper admin authorization); test auth, chat persistence, and DB connections; GitHub repo untouched; no publish/deploy without approval; report changes and test results.
- **Neon inspection done:** no Neon connection string, `DATABASE_URL`, or Neon packages exist — the project's available Supabase instance is the only Postgres target.
- **Completed so far:**
  - Supabase schema built and verified: 23 tables (users, sessions, private messages, reactions, receipts, pins, contacts, chat locks, reels + interactions, follows, reports, copyright claims, stories, story views, and a new general-messages table to replace the JSON file). RLS enabled; least-privilege app role `chatspace_app` created.
  - Local startup fixed: broken native build of the SQLite driver rebuilt; app boots; zero application code changes.
  - Tests passing: syntax check, server boot, home page 200, chat/reels 401 unauthenticated, Creator Studio login 200 + dashboard 302 redirect, login API rejects bad credentials.
- **Remaining for Phase 1:** actual data cutover to Supabase (blocked: Supabase pooler rejects the `chatspace_app` role — tenant config issue; app still runs on SQLite), pre-migration backup, dev-database testing, rate limiting, CSRF, security headers, secure admin flag.
- Replace hardcoded owner username with a secure admin flag via env; never store or echo PINs, tokens, or credentials in memory or code.
- General chat JSON file rewritten per message (data-loss/perf risk) — migrating to the new general-messages table.
- No test suite exists beyond a syntax check; automated tests are Phase 4.
- Later phases (proposal, not started): Phase 2 unified premium design system; Phase 3 social upgrades (polished reels player, full-screen story viewer, chat presence/typing/unread badges, user profiles, simplified camera capture flow); Phase 4 automated tests, build pipeline, deployment readiness.

## Open questions & assumptions

- Assumed Neon is out (none found) and Supabase fully replaces SQLite — confirm at cutover; SQLite fallback may be dropped.
- Supabase `chatspace_app` role being rejected by the pooler is a Supabase-side tenant issue — needs resolution before data migration.
- Cloudinary/env keys (uploads, email, Google OAuth) may not be configured — verify before media features.
- Camera feature scope (full Studio vs. simplified photo→story capture) not yet confirmed.
- Await user's "continue Phase 1" to finish data cutover with backup and verification.