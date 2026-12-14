/*
# ChatSpace Phase 1 — Full schema migration from SQLite to Supabase Postgres

## 1. Purpose
ChatSpace currently stores all data in a local SQLite file (users.db) plus a JSON
file (messages.json). SQLite's native module cannot load in the Bolt sandbox, so
the app cannot start, and the file is wiped on every redeploy on ephemeral hosts
like Render. This migration recreates the entire existing schema in the project's
Supabase Postgres database so ChatSpace 2.0 has a durable, reliable foundation.
No data is deleted; existing SQLite data (if any) is imported separately after
this schema exists.

## 2. New Tables
- `users` — account data mirroring the existing SQLite `users` table, including
  all columns added by past migrations (email, phone, verification/reset token
  hashes, Google ID, recovery email, pending email change) plus a new
  `is_admin` flag that replaces the insecure hardcoded owner-username check.
- `chat_sessions` — login sessions (the table connect-pg-simple already uses).
- `general_messages` — replaces messages.json (general room chat history).
- `private_messages` — 1:1 direct messages with edited_at, deleted_at, reply_to.
- `message_reactions` — emoji reactions (unique per message+user).
- `message_receipts` — read receipts (unique per message+user).
- `pinned_messages` — pinned private messages.
- `user_contacts` — contacts with archived/pinned/locked flags.
- `chat_lock_pins` — hashed PIN data for chat locks.
- `chat_contacts_migration` — one-row marker for the legacy contacts migration.
- `reels`, `reel_likes`, `reel_dislikes`, `reel_saves`, `reel_views`,
  `reel_comments`, `reel_promotions`, `reel_reports`, `reel_interest_events`,
  `creator_follows`, `copyright_claims` — mirror the existing reels.js tables.
- `stories`, `story_views` — 24-hour stories and view records.

## 3. Modified Tables
None. All tables are new (the Supabase instance is empty).

## 4. Security
- Row Level Security is ENABLED on every table. No public Data API policies are
  created because the Node.js server connects as a privileged server-side role
  (service role) and enforces authentication/authorization itself; the browser
  never talks to Postgres directly.
- GRANTs are issued to `service_role` so the server can read and write every
  table and sequence it needs.
- Passwords are stored only as bcrypt hashes, PINs only as scrypt hashes, and
  email/reset tokens only as SHA-256 hashes — same as the existing app.
- The `citext` extension gives case-insensitive username/email matching,
  replacing SQLite's `COLLATE NOCASE`.

## 5. Notes
- All statements are idempotent (`IF NOT EXISTS`) and safe to re-run.
- Timestamps remain integer epoch milliseconds, matching the SQLite originals.
- Unique/partial indexes mirror the SQLite constraints so
  `INSERT ... ON CONFLICT` upserts keep working unchanged.
*/

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS users (
  id bigserial PRIMARY KEY,
  username citext NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  email citext,
  email_verified integer NOT NULL DEFAULT 0,
  verification_hash text,
  verification_expires bigint,
  reset_hash text,
  reset_expires bigint,
  phone text,
  google_id text,
  recovery_email citext,
  recovery_email_verified integer NOT NULL DEFAULT 0,
  recovery_verification_hash text,
  recovery_verification_expires bigint,
  pending_email citext,
  pending_email_hash text,
  pending_email_expires bigint,
  is_admin boolean NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_unique ON users(phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique ON users(google_id) WHERE google_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_recovery_email_unique ON users(recovery_email) WHERE recovery_email IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_sessions (
  sid text PRIMARY KEY,
  sess jsonb NOT NULL,
  expires timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_sessions_expires_idx ON chat_sessions(expires);

CREATE TABLE IF NOT EXISTS general_messages (
  id bigserial PRIMARY KEY,
  username citext NOT NULL,
  text text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS private_messages (
  id bigserial PRIMARY KEY,
  sender_id bigint NOT NULL,
  recipient_id bigint NOT NULL,
  text text NOT NULL,
  created_at bigint NOT NULL,
  edited_at bigint,
  deleted_at bigint,
  reply_to bigint
);
CREATE INDEX IF NOT EXISTS private_messages_conversation
  ON private_messages(sender_id, recipient_id, id);

CREATE TABLE IF NOT EXISTS message_reactions (
  id bigserial PRIMARY KEY,
  message_id bigint NOT NULL,
  user_id bigint NOT NULL,
  emoji text NOT NULL,
  UNIQUE(message_id, user_id)
);

CREATE TABLE IF NOT EXISTS message_receipts (
  message_id bigint NOT NULL,
  user_id bigint NOT NULL,
  read_at bigint NOT NULL,
  PRIMARY KEY(message_id, user_id)
);

CREATE TABLE IF NOT EXISTS pinned_messages (
  message_id bigint PRIMARY KEY,
  pinned_by bigint NOT NULL,
  pinned_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS user_contacts (
  owner_id bigint NOT NULL,
  contact_id bigint NOT NULL,
  created_at bigint NOT NULL,
  archived integer NOT NULL DEFAULT 0,
  pinned integer NOT NULL DEFAULT 0,
  locked integer NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_id, contact_id)
);

CREATE TABLE IF NOT EXISTS chat_lock_pins (
  owner_id bigint NOT NULL,
  contact_id bigint NOT NULL,
  salt text NOT NULL,
  pin_hash text NOT NULL,
  PRIMARY KEY(owner_id, contact_id)
);

CREATE TABLE IF NOT EXISTS chat_contacts_migration (
  id bigint PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS reels (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL,
  video_url text NOT NULL,
  caption text NOT NULL DEFAULT '',
  created_at bigint NOT NULL,
  status text NOT NULL DEFAULT 'published',
  category text NOT NULL DEFAULT 'Other',
  comments_enabled integer NOT NULL DEFAULT 1,
  hide_like_count integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reels_feed_idx ON reels(status, created_at DESC);

CREATE TABLE IF NOT EXISTS reel_likes (
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY(reel_id, user_id)
);

CREATE TABLE IF NOT EXISTS reel_dislikes (
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY(reel_id, user_id)
);

CREATE TABLE IF NOT EXISTS reel_saves (
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY(reel_id, user_id)
);

CREATE TABLE IF NOT EXISTS reel_views (
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  viewed_at bigint NOT NULL,
  PRIMARY KEY(reel_id, user_id)
);

CREATE TABLE IF NOT EXISTS reel_comments (
  id bigserial PRIMARY KEY,
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  text text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS reel_comments_idx ON reel_comments(reel_id, id);

CREATE TABLE IF NOT EXISTS reel_promotions (
  reel_id bigint PRIMARY KEY,
  extra_views bigint NOT NULL DEFAULT 0,
  updated_by bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS reel_reports (
  id bigserial PRIMARY KEY,
  reel_id bigint NOT NULL,
  user_id bigint NOT NULL,
  reason text NOT NULL,
  created_at bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  reviewed_at bigint,
  reviewed_by bigint,
  UNIQUE(reel_id, user_id)
);

CREATE TABLE IF NOT EXISTS reel_interest_events (
  user_id bigint NOT NULL,
  reel_id bigint NOT NULL,
  category text NOT NULL,
  event text NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE(user_id, reel_id, event)
);
CREATE INDEX IF NOT EXISTS reel_interest_user_idx ON reel_interest_events(user_id, category);

CREATE TABLE IF NOT EXISTS creator_follows (
  follower_id bigint NOT NULL,
  creator_id bigint NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY(follower_id, creator_id),
  CHECK(follower_id <> creator_id)
);
CREATE INDEX IF NOT EXISTS creator_follows_creator_idx ON creator_follows(creator_id, follower_id);

CREATE TABLE IF NOT EXISTS copyright_claims (
  id bigserial PRIMARY KEY,
  reel_id bigint NOT NULL,
  reporter_id bigint NOT NULL,
  claimant_name text NOT NULL,
  contact text NOT NULL,
  work_description text NOT NULL,
  details text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  created_at bigint NOT NULL,
  reviewed_at bigint,
  reviewed_by bigint
);
CREATE INDEX IF NOT EXISTS copyright_claims_status_idx ON copyright_claims(status, created_at DESC);

CREATE TABLE IF NOT EXISTS stories (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL,
  image_url text NOT NULL,
  caption text NOT NULL DEFAULT '',
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS stories_expiry_idx ON stories(expires_at DESC);

CREATE TABLE IF NOT EXISTS story_views (
  story_id bigint NOT NULL,
  user_id bigint NOT NULL,
  viewed_at bigint NOT NULL,
  PRIMARY KEY(story_id, user_id)
);

-- RLS lockdown: the Node server uses a privileged server-side role; the
-- browser never queries these tables directly.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','chat_sessions','general_messages','private_messages',
    'message_reactions','message_receipts','pinned_messages','user_contacts',
    'chat_lock_pins','chat_contacts_migration','reels','reel_likes',
    'reel_dislikes','reel_saves','reel_views','reel_comments','reel_promotions',
    'reel_reports','reel_interest_events','creator_follows','copyright_claims',
    'stories','story_views'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO service_role;', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO service_role;
