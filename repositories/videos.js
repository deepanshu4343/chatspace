"use strict";

const { query, queryOne, queryMany, transaction } = require("../postgres");

function numberRow(row) {
  if (!row) return null;
  for (const key of ["id","channel_id","user_id","video_id","viewer_id","subscriber_id"]) {
    if (row[key] != null) row[key] = Number(row[key]);
  }
  for (const key of ["created_at","views","comments","subscribers","duration_seconds"]) {
    if (row[key] != null) row[key] = Number(row[key]);
  }
  return row;
}

async function publish(channelId, video) {
  return numberRow(await queryOne(
    `INSERT INTO videos(channel_id,title,description,video_url,cloudinary_public_id,thumbnail_url,category,visibility,duration_seconds,status,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'published',$10) RETURNING *`,
    [channelId,video.title,video.description,video.videoUrl,video.cloudinaryPublicId || null,video.thumbnailUrl || null,video.category,video.visibility,video.durationSeconds,Date.now()]
  ));
}

async function listPublic({ search = "", category = "", limit = 30, offset = 0 } = {}) {
  const values = [];
  let where = "v.status='published' AND v.visibility='public'";
  if (search) {
    values.push("%" + search.replace(/[\\%_]/g, "\\$&") + "%");
    where += ` AND (v.title ILIKE $${values.length} OR v.description ILIKE $${values.length} OR u.username ILIKE $${values.length})`;
  }
  if (category) { values.push(category); where += ` AND v.category=$${values.length}`; }
  values.push(limit, offset);
  const rows = await queryMany(
    `SELECT v.id,v.channel_id,v.title,v.description,v.video_url,v.thumbnail_url,v.category,v.duration_seconds,v.created_at,u.username AS channel_name,
      (SELECT COUNT(*) FROM video_views x WHERE x.video_id=v.id) AS views,
      (SELECT COUNT(*) FROM video_comments c WHERE c.video_id=v.id) AS comments,
      (SELECT COUNT(*) FROM channel_subscriptions s WHERE s.channel_id=v.channel_id) AS subscribers
     FROM videos v JOIN users u ON u.id=v.channel_id WHERE ${where}
     ORDER BY v.created_at DESC LIMIT $${values.length-1} OFFSET $${values.length}`,
    values
  );
  return rows.map(numberRow);
}

async function findPublic(id) {
  return numberRow(await queryOne(
    `SELECT v.id,v.channel_id,v.title,v.description,v.video_url,v.thumbnail_url,v.category,v.duration_seconds,v.created_at,u.username AS channel_name,
      (SELECT COUNT(*) FROM video_views x WHERE x.video_id=v.id) AS views,
      (SELECT COUNT(*) FROM video_comments c WHERE c.video_id=v.id) AS comments,
      (SELECT COUNT(*) FROM channel_subscriptions s WHERE s.channel_id=v.channel_id) AS subscribers
     FROM videos v JOIN users u ON u.id=v.channel_id
     WHERE v.id=$1 AND v.status='published' AND v.visibility IN ('public','unlisted')`, [id]
  ));
}

async function recordView(videoId, viewerId) {
  const result = await query(
    "INSERT INTO video_views(video_id,viewer_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [videoId,viewerId,Date.now()]
  );
  return result.rowCount > 0;
}

async function addComment(videoId,userId,text) {
  return numberRow(await queryOne(
    "INSERT INTO video_comments(video_id,user_id,text,created_at) SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM videos WHERE id=$1 AND status='published' AND comments_enabled=TRUE AND visibility IN ('public','unlisted')) RETURNING id,video_id,user_id,text,created_at",
    [videoId,userId,text,Date.now()]
  ));
}

async function listComments(videoId) {
  return (await queryMany(
    "SELECT c.id,c.video_id,c.user_id,c.text,c.created_at,u.username FROM video_comments c JOIN users u ON u.id=c.user_id WHERE c.video_id=$1 ORDER BY c.id DESC LIMIT 100",
    [videoId]
  )).map(numberRow);
}

async function toggleSubscription(subscriberId,channelId) {
  if (Number(subscriberId)===Number(channelId)) throw new Error("SELF_SUBSCRIBE");
  return transaction(async client=>{
    const exists=await client.query("SELECT 1 FROM channel_subscriptions WHERE subscriber_id=$1 AND channel_id=$2 FOR UPDATE",[subscriberId,channelId]);
    if(exists.rowCount) await client.query("DELETE FROM channel_subscriptions WHERE subscriber_id=$1 AND channel_id=$2",[subscriberId,channelId]);
    else await client.query("INSERT INTO channel_subscriptions(subscriber_id,channel_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[subscriberId,channelId,Date.now()]);
    const count=await client.query("SELECT COUNT(*) AS n FROM channel_subscriptions WHERE channel_id=$1",[channelId]);
    return {subscribed:!exists.rowCount,subscribers:Number(count.rows[0].n)};
  });
}

async function channel(channelId,viewerId) {
  const owner=await queryOne("SELECT id,username FROM users WHERE id=$1",[channelId]);
  if(!owner)return null;
  const [subs,count,following]=await Promise.all([
    queryOne("SELECT COUNT(*) AS n FROM channel_subscriptions WHERE channel_id=$1",[channelId]),
    queryOne("SELECT COUNT(*) AS n FROM videos WHERE channel_id=$1 AND status='published' AND visibility='public'",[channelId]),
    queryOne("SELECT 1 FROM channel_subscriptions WHERE subscriber_id=$1 AND channel_id=$2",[viewerId,channelId])
  ]);
  return {id:Number(owner.id),username:owner.username,subscribers:Number(subs.n),videoCount:Number(count.n),subscribed:Boolean(following)};
}

async function creatorVideos(channelId,viewerId) {
  return (await queryMany(
    `SELECT v.id,v.title,v.description,v.thumbnail_url,v.category,v.visibility,v.duration_seconds,v.created_at,
      (SELECT COUNT(*) FROM video_views x WHERE x.video_id=v.id) AS views,
      (SELECT COUNT(*) FROM video_comments c WHERE c.video_id=v.id) AS comments
     FROM videos v WHERE v.channel_id=$1 AND v.status='published' AND (v.visibility='public' OR v.channel_id=$2)
     ORDER BY v.created_at DESC LIMIT 100`,[channelId,viewerId]
  )).map(numberRow);
}

async function setSettings(videoId,channelId,settings) {
  return queryOne(
    "UPDATE videos SET title=$1,description=$2,visibility=$3,comments_enabled=$4 WHERE id=$5 AND channel_id=$6 AND status='published' RETURNING id",
    [settings.title,settings.description,settings.visibility,settings.commentsEnabled,videoId,channelId]
  );
}

async function softDelete(videoId,channelId) {
  return queryOne("UPDATE videos SET status='deleted_by_creator' WHERE id=$1 AND channel_id=$2 AND status='published' RETURNING id,cloudinary_public_id",[videoId,channelId]);
}

module.exports={publish,listPublic,findPublic,recordView,addComment,listComments,toggleSubscription,channel,creatorVideos,setSettings,softDelete};
