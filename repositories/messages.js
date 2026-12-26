"use strict";

const { query, queryOne, queryMany, transaction } = require("../postgres");

function normalizeMessage(row) {
  if (!row) return null;
  for (const key of ["id", "sender_id", "recipient_id", "reply_to"]) {
    if (row[key] !== undefined && row[key] !== null) row[key] = Number(row[key]);
  }
  for (const key of ["created_at", "edited_at", "deleted_at"]) {
    if (row[key] !== undefined && row[key] !== null) row[key] = Number(row[key]);
  }
  return row;
}

async function findUser(username) {
  if (typeof username !== "string") return null;
  const clean = username.trim().slice(0, 20);
  if (!clean) return null;
  return queryOne(
    "SELECT id, username FROM users WHERE LOWER(username)=LOWER($1)",
    [clean]
  );
}

async function getMessage(messageId, userId) {
  return normalizeMessage(await queryOne(
    `SELECT * FROM private_messages
      WHERE id=$1 AND (sender_id=$2 OR recipient_id=$2)`,
    [messageId, userId]
  ));
}

async function insertMessage(senderId, recipientId, text, createdAt, replyTo = null) {
  return normalizeMessage(await queryOne(
    `INSERT INTO private_messages(sender_id,recipient_id,text,created_at,reply_to)
     VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [senderId, recipientId, text, createdAt, replyTo]
  ));
}

async function listConversation(firstId, secondId, limit = 200) {
  return queryMany(
    `SELECT * FROM private_messages
      WHERE (sender_id=$1 AND recipient_id=$2)
         OR (sender_id=$2 AND recipient_id=$1)
      ORDER BY id DESC LIMIT $3`,
    [firstId, secondId, limit]
  ).then((rows) => rows.reverse().map(normalizeMessage));
}

async function serializeMessage(message, currentUserId) {
  const row = await queryOne(
    `SELECT m.*,
            COALESCE(sender.username, 'User') AS sender_username,
            EXISTS(SELECT 1 FROM message_receipts mr WHERE mr.message_id=m.id) AS is_read,
            EXISTS(SELECT 1 FROM pinned_messages pm WHERE pm.message_id=m.id) AS is_pinned,
            reply.id AS reply_id,
            reply.text AS reply_text,
            reply.sender_id AS reply_sender_id,
            reply_sender.username AS reply_sender_username
       FROM private_messages m
       LEFT JOIN users sender ON sender.id=m.sender_id
       LEFT JOIN private_messages reply ON reply.id=m.reply_to
       LEFT JOIN users reply_sender ON reply_sender.id=reply.sender_id
      WHERE m.id=$1`,
    [message.id]
  );
  if (!row) return null;
  const reactions = await queryMany(
    "SELECT user_id,emoji FROM message_reactions WHERE message_id=$1",
    [message.id]
  );
  return {
    id: Number(row.id),
    from: row.sender_username,
    text: row.deleted_at ? "This message was deleted." : row.text,
    time: new Date(Number(row.created_at)).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
    created_at: Number(row.created_at),
    mine: Number(row.sender_id) === Number(currentUserId),
    edited: Boolean(row.edited_at),
    deleted: Boolean(row.deleted_at),
    replyTo: row.reply_id ? {
      id: Number(row.reply_id),
      text: row.reply_text,
      username: row.reply_sender_username || "User"
    } : null,
    reactions: reactions.map(reaction => ({ ...reaction, user_id: Number(reaction.user_id) })),
    read: row.is_read,
    pinned: row.is_pinned
  };
}

async function updateMessageText(id, senderId, text, editedAt) {
  return normalizeMessage(await queryOne(
    "UPDATE private_messages SET text=$1,edited_at=$2 WHERE id=$3 AND sender_id=$4 RETURNING *",
    [text, editedAt, id, senderId]
  ));
}

async function deleteMessage(id, senderId, deletedAt) {
  const message = await queryOne(
    "UPDATE private_messages SET text='',deleted_at=$1 WHERE id=$2 AND sender_id=$3 RETURNING *",
    [deletedAt, id, senderId]
  );
  if (!message) return null;
  await query("DELETE FROM message_reactions WHERE message_id=$1", [id]);
  await query("DELETE FROM pinned_messages WHERE message_id=$1", [id]);
  return message;
}

async function toggleReaction(messageId, userId, emoji) {
  const existing = await queryOne(
    "SELECT emoji FROM message_reactions WHERE message_id=$1 AND user_id=$2",
    [messageId, userId]
  );
  if (existing?.emoji === emoji) {
    await query("DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2", [messageId, userId]);
  } else {
    await query(
      `INSERT INTO message_reactions(message_id,user_id,emoji)
       VALUES($1,$2,$3)
       ON CONFLICT(message_id,user_id) DO UPDATE SET emoji=EXCLUDED.emoji`,
      [messageId, userId, emoji]
    );
  }
  return queryMany("SELECT user_id,emoji FROM message_reactions WHERE message_id=$1", [messageId]);
}

async function markRead(senderId, recipientId, upToId, readAt) {
  await query(
    `INSERT INTO message_receipts(message_id,user_id,read_at)
     SELECT id,$2,$4 FROM private_messages
      WHERE sender_id=$1 AND recipient_id=$2 AND id<=$3
     ON CONFLICT(message_id,user_id) DO NOTHING`,
    [senderId, recipientId, upToId, readAt]
  );
}

async function togglePinned(messageId, userId, pinnedAt) {
  return transaction(async client => {
    const existing = await client.query(
      "SELECT message_id FROM pinned_messages WHERE message_id=$1 FOR UPDATE",
      [messageId]
    );
    if (existing.rowCount) {
      await client.query("DELETE FROM pinned_messages WHERE message_id=$1", [messageId]);
      return false;
    }
    await client.query(
      "INSERT INTO pinned_messages(message_id,pinned_by,pinned_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [messageId, userId, pinnedAt]
    );
    const current = await client.query("SELECT message_id FROM pinned_messages WHERE message_id=$1", [messageId]);
    return current.rowCount > 0;
  });
}

module.exports = {
  findUser,
  getMessage,
  insertMessage,
  listConversation,
  serializeMessage,
  updateMessageText,
  deleteMessage,
  toggleReaction,
  markRead,
  togglePinned
};
