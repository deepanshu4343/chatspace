"use strict";

const { queryOne, queryMany, transaction } = require("../postgres");

async function listActive(viewerId, now = Date.now()) {
  const rows = await queryMany(
    "SELECT s.id,s.user_id AS \"creatorId\",s.image_url AS \"imageUrl\",s.caption,s.created_at AS \"createdAt\",s.expires_at AS \"expiresAt\",u.username AS creator,(SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id) AS views,EXISTS(SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=$1) AS viewed FROM stories s JOIN users u ON u.id=s.user_id WHERE s.expires_at>$2 ORDER BY s.created_at DESC LIMIT 200",
    [viewerId, now]
  );
  return rows.map(row => ({
    ...row, id: Number(row.id), creatorId: Number(row.creatorId),
    createdAt: Number(row.createdAt), expiresAt: Number(row.expiresAt),
    views: Number(row.views), viewed: Boolean(row.viewed)
  }));
}

async function create(userId, imageUrl, caption, now = Date.now()) {
  const row = await queryOne(
    "INSERT INTO stories(user_id,image_url,caption,created_at,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING id",
    [userId, imageUrl, caption, now, now + 24 * 60 * 60 * 1000]
  );
  return row ? { id: Number(row.id) } : null;
}

async function markViewed(storyId, userId, now = Date.now()) {
  return queryOne(
    "INSERT INTO story_views(story_id,user_id,viewed_at) SELECT id,$2,$3 FROM stories WHERE id=$1 AND expires_at>$3 ON CONFLICT(story_id,user_id) DO UPDATE SET viewed_at=EXCLUDED.viewed_at RETURNING story_id",
    [storyId, userId, now]
  );
}

async function remove(storyId, userId) {
  return transaction(async client => {
    const owned = await client.query("SELECT id FROM stories WHERE id=$1 AND user_id=$2 FOR UPDATE", [storyId, userId]);
    if (!owned.rowCount) return null;
    await client.query("DELETE FROM story_views WHERE story_id=$1", [storyId]);
    const removed = await client.query("DELETE FROM stories WHERE id=$1 AND user_id=$2 RETURNING id", [storyId, userId]);
    return removed.rows[0] || null;
  });
}

module.exports = { listActive, create, markViewed, remove };
