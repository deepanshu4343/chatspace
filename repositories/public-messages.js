"use strict";

const { query, queryMany, queryOne } = require("../postgres");

function serialize(row) {
  if (!row) return null;
  const createdAt = Number(row.created_at);
  return {
    id: String(row.id),
    username: row.username,
    text: row.text,
    time: new Date(createdAt).toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit"
    }),
    created_at: createdAt
  };
}

async function listRecent(limit = 200) {
  const rows = await queryMany(
    `SELECT id, username, text, created_at
       FROM general_chat_messages
      ORDER BY id DESC
      LIMIT $1`,
    [Math.max(1, Math.min(Number(limit) || 200, 200))]
  );
  return rows.reverse().map(serialize);
}

async function insert(userId, username, text, createdAt = Date.now()) {
  const row = await queryOne(
    `INSERT INTO general_chat_messages(user_id, username, text, created_at)
     VALUES($1, $2, $3, $4)
     RETURNING id, username, text, created_at`,
    [userId, username, text, createdAt]
  );
  return serialize(row);
}

async function prune(keep = 200) {
  await query(
    `DELETE FROM general_chat_messages
      WHERE id NOT IN (
        SELECT id FROM general_chat_messages ORDER BY id DESC LIMIT $1
      )`,
    [Math.max(1, Math.min(Number(keep) || 200, 200))]
  );
}

module.exports = { listRecent, insert, prune };
