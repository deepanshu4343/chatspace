# Project memory

## Product intent & audience

- **ChatSpace** — Node.js real-time social platform (Express 5 + Socket.IO), six server-rendered HTML pages: auth, chat, stories, reels, Creator Studio login + dashboard.
- Existing features (all to be preserved): email/password auth with email verification (email59.com), Google Sign-In, password reset, username/recovery-email management; private chat with edit/delete/reply/reactions/read receipts/pinning, chat PIN lock, contacts (archive/pin); general chat (last 200 messages, JSON-file-backed); stories (24h expiry, Cloudinary); reels (Cloudinary video, likes/dislikes/saves/views/comments/reports/copyright claims, interest-based feed, follows); Creator Studio analytics; owner-only moderation.
- **Goal: ChatSpace 2.0** — professional social platform inspired by Snapchat, Instagram, YouTube. User mandates: audit-first workflow, no blind rewrites, no feature deletion, no deployment or pushing to the original GitHub repo, approval required before major implementation.

## Brand personality & voice

- Recognizable ChatSpace identity must be preserved while upgrading to a premium, professional standard.
- Codebase currently has mixed Hinglish/English error messages — inconsistent; user-facing copy should be unified.

## Visual design & UX direction

- De facto brand identity: dark navy + mint/purple accents; auth page defines purple then overrides with mint; reels page drifts TikTok-style → YouTube-style mid-file. Target: one unified dark-navy + mint design language across all six pages.
- Each page has its own self-contained stylesheet with 2–4 stacked "redesigns" conflicting inside the same file — consolidate into a shared design system.
- Inter font referenced but never loaded — must actually be loaded.
- Known dead/broken UI to fix: theme toggle (chat) nonfunctional, light-theme toggle dead due to later dark layers, stories button targets nonexistent element, separate stories page unreachable (server redirects to chat), ~9 Camera Studio buttons with no handlers (flash, music, AI, map, memories…), hardcoded fake demo stories in real story list, browser `alert`-style popups for reports/copyright/message actions (replace with proper dialogs).

## Decisions, constraints & rationale

- **No code changes yet**; audit delivered, roadmap approved-pending. Four-phase roadmap agreed as proposal:
  1. Foundation: migrate all data (users, sessions, messages, reels, stories) to the project's available-but-unused Supabase instance (fixes reliability + ephemeral-host data loss on Render); add rate limiting, CSRF protection, security headers; replace hardcoded owner username (`Owner-Deepanshu` via env) with a secure admin flag. SQLite (better-sqlite3 native module) fails to load in this environment — app currently cannot start.
  2. Unified premium design system (Phase 2 scope above).
  3. Social upgrades: polished reels player, full-screen story viewer with proper entry, chat presence/typing/unread badges, user profiles (avatars, bios, follower counts) connecting chat/stories/reels, simplified camera capture flow.
  4. Automated backend tests, build pipeline, deployment readiness beyond Render free tier.
- General chat history in a JSON file (not DB), rewritten per message, capped at 200 — data-loss and perf risk; migrate to DB.
- Mixed Hinglish error messages in auth to be unified.
- No tests exist; only a syntax check (currently passing).
- Keep auth/session model (session-based, SQLite/Postgres via `DATABASE_URL`) but harden per Phase 1. Never store or echo any PINs, tokens, or credentials in memory or code.

## Open questions & assumptions

- Awaiting user approval on which phase(s) to start.
- Cloudinary/env keys (uploads, email, Google OAuth) may not be configured — verify before implementing media features.
- Whether Supabase migration should preserve SQLite fallback or replace it entirely — assume replace, confirm with user.
- Desired scope of camera feature (full Studio vs. simplified photo→story capture) not yet confirmed.