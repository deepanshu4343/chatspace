"use strict";

require("dotenv").config();
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required. Set it in your environment, then run npm run verify:neon-schema.");
  process.exit(1);
}

const required = {
  users: ["id", "username", "email", "password_hash", "created_at", "email_verified", "verification_id", "verification_last_sent_at", "verification_window_started_at", "verification_send_count", "verification_attempt_window_started_at", "verification_attempt_count", "verification_locked_until", "phone", "google_id", "recovery_email", "pending_email"],
  chat_sessions: ["sid", "sess", "expire"],
  user_contacts: ["owner_id", "contact_id", "created_at", "archived", "pinned", "locked"],
  private_messages: ["id", "sender_id", "recipient_id", "text", "created_at", "edited_at", "deleted_at", "reply_to"],
  message_reactions: ["message_id", "user_id", "emoji"],
  message_receipts: ["message_id", "user_id", "read_at"],
  pinned_messages: ["message_id", "pinned_by", "pinned_at"],
  chat_lock_pins: ["owner_id", "contact_id", "salt", "pin_hash", "pin_attempt_count", "pin_locked_until"],
  general_chat_messages: ["id", "user_id", "username", "text", "created_at"],
  reels: ["id", "user_id", "video_url", "caption", "created_at", "status", "category", "comments_enabled", "hide_like_count"],
  reel_likes: ["reel_id", "user_id", "created_at"],
  reel_dislikes: ["reel_id", "user_id", "created_at"],
  reel_comments: ["id", "reel_id", "user_id", "text", "created_at"],
  reel_saves: ["reel_id", "user_id", "created_at"],
  reel_views: ["reel_id", "user_id", "viewed_at"],
  reel_promotions: ["reel_id", "extra_views", "updated_by", "updated_at"],
  reel_reports: ["id", "reel_id", "user_id", "reason", "created_at", "status", "reviewed_at", "reviewed_by"],
  reel_interest_events: ["user_id", "reel_id", "category", "event", "created_at"],
  creator_follows: ["follower_id", "creator_id", "created_at"],
  copyright_claims: ["id", "reel_id", "reporter_id", "claimant_name", "contact", "work_description", "details", "status", "created_at", "reviewed_at", "reviewed_by"],
  stories: ["id", "user_id", "image_url", "caption", "created_at", "expires_at"],
  story_views: ["story_id", "user_id", "viewed_at"],
  videos: ["id","channel_id","title","description","video_url","cloudinary_public_id","thumbnail_url","category","visibility","duration_seconds","status","comments_enabled","created_at"],
  channel_subscriptions: ["subscriber_id","channel_id","created_at"],
  video_views: ["video_id","viewer_id","created_at"],
  video_comments: ["id","video_id","user_id","text","created_at"]
};

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000, max: 1 });
  try {
    const result = await pool.query(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema()"
    );
    const actual = new Map();
    for (const row of result.rows) {
      if (!actual.has(row.table_name)) actual.set(row.table_name, new Set());
      actual.get(row.table_name).add(row.column_name);
    }
    const missing = [];
    for (const [table, columns] of Object.entries(required)) {
      const found = actual.get(table);
      if (!found) {
        missing.push(table + " (table missing)");
        continue;
      }
      for (const column of columns) if (!found.has(column)) missing.push(table + "." + column);
    }
    const uniqueIndexes = await pool.query(`
      SELECT t.relname AS table_name,
             array_to_string(array_agg(a.attname ORDER BY k.ordinality), ',') AS columns
        FROM pg_index i
        JOIN pg_class t ON t.oid=i.indrelid
        JOIN pg_namespace ns ON ns.oid=t.relnamespace
        JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum,ordinality) ON TRUE
        JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
       WHERE ns.nspname=current_schema()
         AND i.indisunique
         AND i.indpred IS NULL
         AND i.indexprs IS NULL
       GROUP BY t.relname,i.indexrelid
    `);
    const uniqueSignatures = new Set(uniqueIndexes.rows.map(row => row.table_name + ":" + row.columns));
    const requiredUnique = [
      ["users", ["id"]], ["users", ["username"]],
      ["chat_sessions", ["sid"]],
      ["user_contacts", ["owner_id", "contact_id"]],
      ["private_messages", ["id"]],
      ["message_reactions", ["message_id", "user_id"]],
      ["message_receipts", ["message_id", "user_id"]],
      ["pinned_messages", ["message_id"]],
      ["chat_lock_pins", ["owner_id", "contact_id"]],
      ["general_chat_messages", ["id"]],
      ["reels", ["id"]],
      ["reel_likes", ["reel_id", "user_id"]],
      ["reel_dislikes", ["reel_id", "user_id"]],
      ["reel_comments", ["id"]],
      ["reel_saves", ["reel_id", "user_id"]],
      ["reel_views", ["reel_id", "user_id"]],
      ["reel_promotions", ["reel_id"]],
      ["reel_reports", ["reel_id", "user_id"]],
      ["reel_interest_events", ["user_id", "reel_id", "event"]],
      ["creator_follows", ["follower_id", "creator_id"]],
      ["copyright_claims", ["id"]],
      ["stories", ["id"]],
      ["story_views", ["story_id", "user_id"]],
      ["videos", ["id"]],
      ["channel_subscriptions", ["subscriber_id", "channel_id"]],
      ["video_views", ["video_id", "viewer_id"]]
    ];
    for (const [table, columns] of requiredUnique) {
      if (!uniqueSignatures.has(table + ":" + columns.join(","))) {
        missing.push(table + " unique index (" + columns.join(", ") + ")");
      }
    }

    const flagTypes = await pool.query(
      "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='reels' AND column_name IN ('comments_enabled','hide_like_count')"
    );
    const actualFlagTypes = new Map(flagTypes.rows.map(row => [row.column_name, row.data_type]));
    for (const column of ["comments_enabled", "hide_like_count"]) {
      if (actualFlagTypes.get(column) !== "boolean") missing.push("reels." + column + " (expected BOOLEAN)");
    }
    if (missing.length) {
      console.error("Neon schema verification failed. Missing or incompatible schema elements:");
      for (const item of missing) console.error(" - " + item);
      process.exitCode = 1;
    } else {
      console.log("Neon schema verification passed: all required ChatSpace tables and columns are present.");
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error("Neon schema verification failed:", error.message);
  process.exitCode = 1;
});
