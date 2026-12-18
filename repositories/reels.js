"use strict";

const { query, queryOne, queryMany, transaction } = require("../postgres");

const REACTION_TABLES = new Set(["reel_likes", "reel_dislikes", "reel_saves"]);

function normalize(row) {
  if (!row) return null;
  for (const key of ["id", "user_id", "reel_id", "creator_id", "follower_id", "updated_by", "reviewed_by"]) {
    if (row[key] != null) row[key] = Number(row[key]);
  }
  for (const key of ["created_at", "viewed_at", "updated_at", "reviewed_at", "extra_views"]) {
    if (row[key] != null) row[key] = Number(row[key]);
  }
  return row;
}

async function findReel(id) {
  return normalize(await queryOne(
    "SELECT r.*,u.username FROM reels r JOIN users u ON u.id=r.user_id WHERE r.id=$1 AND r.status='published'",
    [id]
  ));
}

async function createReel(userId, videoUrl, caption, category, createdAt = Date.now()) {
  return normalize(await queryOne(
    "INSERT INTO reels(user_id,video_url,caption,created_at,status,category) VALUES($1,$2,$3,$4,'published',$5) RETURNING *",
    [userId, videoUrl, caption, createdAt, category]
  ));
}

async function listFeed(viewerId, mode = "for-you", limit = 100) {
  let sql;
  let values;
  if (mode === "following") {
    sql = "SELECT r.*,u.username FROM reels r JOIN users u ON u.id=r.user_id JOIN creator_follows f ON f.creator_id=r.user_id AND f.follower_id=$1 WHERE r.status='published' ORDER BY r.created_at DESC LIMIT $2";
    values = [viewerId, limit];
  } else if (mode === "saved") {
    sql = "SELECT r.*,u.username FROM reels r JOIN users u ON u.id=r.user_id JOIN reel_saves s ON s.reel_id=r.id WHERE s.user_id=$1 AND r.status='published' ORDER BY s.created_at DESC LIMIT $2";
    values = [viewerId, limit];
  } else if (mode === "explore") {
    sql = "SELECT r.*,u.username FROM reels r JOIN users u ON u.id=r.user_id WHERE r.status='published' ORDER BY r.created_at DESC LIMIT $1";
    values = [limit];
  } else {
    sql = "SELECT r.*,u.username,COALESCE((SELECT SUM(CASE e.event WHEN 'view' THEN 1 WHEN 'like' THEN 4 WHEN 'save' THEN 5 WHEN 'not_interested' THEN -8 ELSE 0 END) FROM reel_interest_events e WHERE e.user_id=$1 AND e.category=r.category),0) AS interest_score FROM reels r JOIN users u ON u.id=r.user_id WHERE r.status='published' ORDER BY interest_score DESC,r.created_at DESC LIMIT $2";
    values = [viewerId, limit];
  }
  return (await queryMany(sql, values)).map(normalize);
}

async function serializeReel(row, viewerId) {
  const s = await queryOne(
    "SELECT (SELECT COUNT(*) FROM reel_likes WHERE reel_id=$1) AS likes,(SELECT COUNT(*) FROM reel_comments WHERE reel_id=$1) AS comments,(SELECT COUNT(*) FROM reel_dislikes WHERE reel_id=$1) AS dislikes,(SELECT COUNT(*) FROM reel_views WHERE reel_id=$1) AS views,COALESCE((SELECT extra_views FROM reel_promotions WHERE reel_id=$1),0) AS promotional_views,EXISTS(SELECT 1 FROM reel_likes WHERE reel_id=$1 AND user_id=$2) AS liked,EXISTS(SELECT 1 FROM reel_dislikes WHERE reel_id=$1 AND user_id=$2) AS disliked,EXISTS(SELECT 1 FROM reel_saves WHERE reel_id=$1 AND user_id=$2) AS saved,EXISTS(SELECT 1 FROM creator_follows WHERE follower_id=$2 AND creator_id=$3) AS following",
    [row.id, viewerId, row.user_id]
  );
  return {
    id: Number(row.id), creatorId: Number(row.user_id), videoUrl: row.video_url,
    caption: row.caption, category: row.category || "Other", creator: row.username,
    createdAt: Number(row.created_at), likes: Number(row.hide_like_count) ? null : Number(s.likes),
    hideLikeCount: Boolean(row.hide_like_count), commentsEnabled: Number(row.comments_enabled) !== 0,
    dislikes: Number(s.dislikes), comments: Number(s.comments), views: Number(s.views),
    promotionalViews: Number(s.promotional_views), liked: Boolean(s.liked),
    disliked: Boolean(s.disliked), saved: Boolean(s.saved), following: Boolean(s.following),
    isOwner: Number.isSafeInteger(Number(process.env.OWNER_USER_ID)) && Number(process.env.OWNER_USER_ID) > 0 && Number(row.user_id) === Number(process.env.OWNER_USER_ID)
  };
}

async function toggleReaction(table, reelId, userId, oppositeTable = null, event = null, category = "Other") {
  if (!REACTION_TABLES.has(table) || (oppositeTable && !REACTION_TABLES.has(oppositeTable))) throw new Error("Invalid reaction table.");
  return transaction(async client => {
    const existing = await client.query("SELECT 1 FROM " + table + " WHERE reel_id=$1 AND user_id=$2 FOR UPDATE", [reelId, userId]);
    if (existing.rowCount) {
      await client.query("DELETE FROM " + table + " WHERE reel_id=$1 AND user_id=$2", [reelId, userId]);
      return false;
    }
    if (oppositeTable) await client.query("DELETE FROM " + oppositeTable + " WHERE reel_id=$1 AND user_id=$2", [reelId, userId]);
    await client.query("INSERT INTO " + table + "(reel_id,user_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [reelId, userId, Date.now()]);
    if (event) await client.query("INSERT INTO reel_interest_events(user_id,reel_id,category,event,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [userId, reelId, category, event, Date.now()]);
    return true;
  });
}

async function recordView(reelId, userId, category) {
  return transaction(async client => {
    const inserted = await client.query("INSERT INTO reel_views(reel_id,user_id,viewed_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING reel_id", [reelId, userId, Date.now()]);
    if (inserted.rowCount) await client.query("INSERT INTO reel_interest_events(user_id,reel_id,category,event,created_at) VALUES($1,$2,$3,'view',$4) ON CONFLICT DO NOTHING", [userId, reelId, category || "Other", Date.now()]);
    const count = await client.query("SELECT COUNT(*) AS n FROM reel_views WHERE reel_id=$1", [reelId]);
    return Number(count.rows[0].n);
  });
}

async function recordInterest(userId, reelId, category, event) {
  await query("INSERT INTO reel_interest_events(user_id,reel_id,category,event,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [userId, reelId, category || "Other", event, Date.now()]);
}

async function listComments(reelId) {
  return (await queryMany("SELECT c.id,c.text,c.created_at,u.username FROM reel_comments c JOIN users u ON u.id=c.user_id WHERE c.reel_id=$1 ORDER BY c.id DESC LIMIT 100", [reelId])).map(normalize);
}

async function addComment(reelId, userId, text) {
  return normalize(await queryOne("INSERT INTO reel_comments(reel_id,user_id,text,created_at) VALUES($1,$2,$3,$4) RETURNING id", [reelId, userId, text, Date.now()]));
}

async function toggleFollow(followerId, creatorId) {
  return transaction(async client => {
    const existing = await client.query("SELECT 1 FROM creator_follows WHERE follower_id=$1 AND creator_id=$2 FOR UPDATE", [followerId, creatorId]);
    if (existing.rowCount) await client.query("DELETE FROM creator_follows WHERE follower_id=$1 AND creator_id=$2", [followerId, creatorId]);
    else await client.query("INSERT INTO creator_follows(follower_id,creator_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [followerId, creatorId, Date.now()]);
    const count = await client.query("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id=$1", [creatorId]);
    return { following: !existing.rowCount, followers: Number(count.rows[0].n) };
  });
}

async function listFollowing(userId) {
  return (await queryMany("SELECT u.id,u.username,COUNT(r.id) AS reel_count FROM creator_follows f JOIN users u ON u.id=f.creator_id LEFT JOIN reels r ON r.user_id=u.id AND r.status='published' WHERE f.follower_id=$1 GROUP BY u.id,u.username ORDER BY LOWER(u.username)", [userId])).map(row => ({ ...normalize(row), reel_count: Number(row.reel_count || 0) }));
}

async function creatorProfile(creatorId, viewerId) {
  const creator = normalize(await queryOne("SELECT id,username FROM users WHERE id=$1", [creatorId]));
  if (!creator) return null;
  const [followers, reelCount, following] = await Promise.all([
    queryOne("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id=$1", [creatorId]),
    queryOne("SELECT COUNT(*) AS n FROM reels WHERE user_id=$1 AND status='published'", [creatorId]),
    queryOne("SELECT 1 FROM creator_follows WHERE follower_id=$1 AND creator_id=$2", [viewerId, creatorId])
  ]);
  return { creator, followers: Number(followers.n), reelCount: Number(reelCount.n), following: Boolean(following) };
}

async function setReelSettings(reelId, userId, commentsEnabled, hideLikeCount) {
  return queryOne("UPDATE reels SET comments_enabled=$1,hide_like_count=$2 WHERE id=$3 AND user_id=$4 AND status='published' RETURNING id", [Boolean(commentsEnabled), Boolean(hideLikeCount), reelId, userId]);
}

async function softDeleteReel(reelId, userId, status = "deleted_by_creator") {
  return queryOne("UPDATE reels SET status=$1 WHERE id=$2 AND user_id=$3 RETURNING id", [status, reelId, userId]);
}

async function deleteCreatorComment(commentId, creatorId) {
  return queryOne("DELETE FROM reel_comments c USING reels r WHERE c.id=$1 AND r.id=c.reel_id AND r.user_id=$2 RETURNING c.id", [commentId, creatorId]);
}

async function reportReel(reelId, userId, reason) {
  return queryOne("INSERT INTO reel_reports(reel_id,user_id,reason,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(reel_id,user_id) DO NOTHING RETURNING id", [reelId, userId, reason, Date.now()]);
}

async function createCopyrightClaim(reelId, reporterId, claim) {
  return queryOne("INSERT INTO copyright_claims(reel_id,reporter_id,claimant_name,contact,work_description,details,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id", [reelId, reporterId, claim.claimantName, claim.contact, claim.workDescription, claim.details, Date.now()]);
}

async function creatorOverview(userId) {
  const [summary, followers, videos, dailyViews, recentComments, categories] = await Promise.all([
    queryOne("SELECT COUNT(*) AS reels,COALESCE(SUM((SELECT COUNT(*) FROM reel_views v WHERE v.reel_id=r.id)),0) AS views,COALESCE(SUM((SELECT COUNT(*) FROM reel_likes l WHERE l.reel_id=r.id)),0) AS likes,COALESCE(SUM((SELECT COUNT(*) FROM reel_dislikes d WHERE d.reel_id=r.id)),0) AS dislikes,COALESCE(SUM((SELECT COUNT(*) FROM reel_comments c WHERE c.reel_id=r.id)),0) AS comments FROM reels r WHERE r.user_id=$1 AND r.status='published'", [userId]),
    queryOne("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id=$1", [userId]),
    queryMany("SELECT r.id,r.caption,r.category,r.created_at,r.comments_enabled,r.hide_like_count,(SELECT COUNT(*) FROM reel_views v WHERE v.reel_id=r.id) AS views,(SELECT COUNT(*) FROM reel_likes l WHERE l.reel_id=r.id) AS likes,(SELECT COUNT(*) FROM reel_dislikes d WHERE d.reel_id=r.id) AS dislikes,(SELECT COUNT(*) FROM reel_comments c WHERE c.reel_id=r.id) AS comments FROM reels r WHERE r.user_id=$1 AND r.status='published' ORDER BY r.created_at DESC LIMIT 100", [userId]),
    queryMany("SELECT TO_CHAR(TO_TIMESTAMP(v.viewed_at/1000.0),'YYYY-MM-DD') AS day,COUNT(*) AS views FROM reel_views v JOIN reels r ON r.id=v.reel_id WHERE r.user_id=$1 AND v.viewed_at >= $2 GROUP BY day ORDER BY day", [userId, Date.now()-6*86400000]),
    queryMany("SELECT c.id,c.text,c.created_at,c.reel_id,r.caption,u.username FROM reel_comments c JOIN reels r ON r.id=c.reel_id JOIN users u ON u.id=c.user_id WHERE r.user_id=$1 ORDER BY c.created_at DESC LIMIT 100", [userId]),
    queryMany("SELECT COALESCE(r.category,'Other') AS category,COUNT(*) AS reels,COALESCE(SUM((SELECT COUNT(*) FROM reel_views v WHERE v.reel_id=r.id)),0) AS views FROM reels r WHERE r.user_id=$1 AND r.status='published' GROUP BY r.category ORDER BY views DESC", [userId])
  ]);
  const numericSummary = {};
  for (const key of ["reels", "views", "likes", "dislikes", "comments"]) {
    numericSummary[key] = Number(summary[key] || 0);
  }

  return {
    summary: { ...numericSummary, followers: Number(followers.n || 0) },
    videos: videos.map(row => {
      const item = normalize(row);
      for (const key of ["views", "likes", "dislikes", "comments"]) item[key] = Number(item[key] || 0);
      item.comments_enabled = Number(item.comments_enabled) !== 0;
      item.hide_like_count = Boolean(item.hide_like_count);
      return item;
    }),
    dailyViews: dailyViews.map(row => ({ ...row, views: Number(row.views || 0) })),
    recentComments: recentComments.map(row => normalize(row)),
    categories: categories.map(row => ({
      ...row,
      reels: Number(row.reels || 0),
      views: Number(row.views || 0)
    }))
  };
}

async function updatePromotionalViews(reelId, amount, ownerId) {
  return queryOne("INSERT INTO reel_promotions(reel_id,extra_views,updated_by,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(reel_id) DO UPDATE SET extra_views=EXCLUDED.extra_views,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at RETURNING extra_views", [reelId, amount, ownerId, Date.now()]);
}

async function listOwnerReports() {
  return queryMany("SELECT rr.*,r.caption,r.video_url,r.status AS reel_status,creator.username AS creator,reporter.username AS reporter FROM reel_reports rr JOIN reels r ON r.id=rr.reel_id JOIN users creator ON creator.id=r.user_id JOIN users reporter ON reporter.id=rr.user_id ORDER BY CASE rr.status WHEN 'pending' THEN 0 ELSE 1 END,rr.created_at DESC LIMIT 200");
}

async function listCopyrightClaims() {
  return queryMany("SELECT c.*,r.caption,r.video_url,u.username AS creator FROM copyright_claims c JOIN reels r ON r.id=c.reel_id JOIN users u ON u.id=r.user_id ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END,c.created_at DESC LIMIT 200");
}

async function reviewCopyrightClaim(claimId, reviewerId, action) {
  return transaction(async client => {
    const result = await client.query("SELECT * FROM copyright_claims WHERE id=$1 FOR UPDATE", [claimId]);
    const claim = result.rows[0];
    if (!claim) return false;
    if (action === "remove") {
      await client.query("UPDATE reels SET status='removed_copyright' WHERE id=$1", [claim.reel_id]);
    } else if (action === "restore") {
      await client.query("UPDATE reels SET status='published' WHERE id=$1", [claim.reel_id]);
    }
    const status = action === "remove" ? "accepted" : action === "restore" ? "restored" : "rejected";
    await client.query("UPDATE copyright_claims SET status=$1,reviewed_at=$2,reviewed_by=$3 WHERE id=$4", [status, Date.now(), reviewerId, claimId]);
    return true;
  });
}

async function reviewReelReport(reportId, reviewerId, action) {
  return transaction(async client => {
    const result = await client.query("SELECT * FROM reel_reports WHERE id=$1 FOR UPDATE", [reportId]);
    const report = result.rows[0];
    if (!report) return false;
    if (action === "remove") await client.query("UPDATE reels SET status='removed_report' WHERE id=$1", [report.reel_id]);
    await client.query("UPDATE reel_reports SET status=$1,reviewed_at=$2,reviewed_by=$3 WHERE id=$4", [action === "remove" ? "actioned" : "dismissed", Date.now(), reviewerId, reportId]);
    return true;
  });
}

module.exports = {
  findReel, createReel, listFeed, serializeReel, toggleReaction, recordView,
  recordInterest, listComments, addComment, toggleFollow, listFollowing,
  creatorProfile, setReelSettings, softDeleteReel, deleteCreatorComment,
  reportReel, createCopyrightClaim, creatorOverview, updatePromotionalViews,
  listOwnerReports, listCopyrightClaims, reviewCopyrightClaim, reviewReelReport
};
