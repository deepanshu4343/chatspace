const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { db, requireAuth } = require("./auth");

const router = express.Router();
const multer = require("multer");
const cloudinary = require("cloudinary").v2;

const videoUpload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir(), filename: (req, file, cb) => cb(null, "chatspace-reel-" + crypto.randomBytes(16).toString("hex") + path.extname(file.originalname).slice(0, 10)) }),
  limits: { fileSize: 500 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const allowed = ["video/mp4", "video/webm", "video/ogg", "video/quicktime"];
    if (!allowed.includes(file.mimetype)) return cb(new Error("Choose an MP4, WebM, OGG, or MOV video."));
    cb(null, true);
  }
});

router.post("/api/reels/upload", requireAuth, (req, res) => {
  if (![process.env.CLOUDINARY_CLOUD_NAME, process.env.CLOUDINARY_API_KEY, process.env.CLOUDINARY_API_SECRET].every(value => typeof value === "string" && value.trim())) {
    return res.status(503).json({ error: "Video uploads are not configured yet. Check all three Cloudinary environment variables in Render." });
  }
  videoUpload.single("video")(req, res, async err => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Video must be 500 MB or smaller." : err.message });
    if (!req.file) return res.status(400).json({ error: "Choose a video first." });
    if (req.body.rightsConfirmed !== "true") return res.status(400).json({ error: "Confirm that you own this video or have permission to use it." });
    const caption = typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 300) : "";
    const category = safeCategory(req.body.category);
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET
    });
    try {
      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_chunked_stream(
          { resource_type: "video", folder: "chatspace/reels", chunk_size: 20000000 },
          (error, result) => error ? reject(error) : resolve(result)
        );
        fs.createReadStream(req.file.path).on("error", reject).pipe(stream);
      });
      if (!uploaded?.secure_url) throw new Error("Cloudinary did not return a secure video URL.");
      if (Number(uploaded.duration) > 90) {
        await cloudinary.uploader.destroy(uploaded.public_id, { resource_type: "video" }).catch(() => {});
        return res.status(400).json({ error: "Reels can be no longer than 1 minute 30 seconds." });
      }
      const result = db.prepare("INSERT INTO reels (user_id, video_url, caption, created_at, status, category) VALUES (?, ?, ?, ?, 'published', ?)").run(req.session.user.id, uploaded.secure_url, caption, Date.now(), category);
      res.status(201).json({ message: "Reel uploaded!", id: result.lastInsertRowid });
    } catch (error) {
      console.error("Reel upload error:", error.message);
      const cloudinaryCode = Number(error.http_code || error.statusCode || 0);
      if (cloudinaryCode === 401 || cloudinaryCode === 403) {
        return res.status(502).json({ error: "Cloudinary rejected the credentials. Check the cloud name, API key and API secret in Render." });
      }
      if (cloudinaryCode === 400) {
        return res.status(502).json({ error: "Cloudinary could not process this video. Try an MP4, WebM, OGG, or MOV video under 500 MB." });
      }
      res.status(502).json({ error: "Cloudinary upload failed. Check your Cloudinary account and try again." });
    } finally {
      if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
    }
  });
});


db.exec("CREATE TABLE IF NOT EXISTS reels (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, video_url TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'published'); CREATE TABLE IF NOT EXISTS reel_dislikes (reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (reel_id, user_id)); CREATE TABLE IF NOT EXISTS reel_likes (reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (reel_id, user_id)); CREATE TABLE IF NOT EXISTS reel_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS reel_saves (reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (reel_id, user_id)); CREATE TABLE IF NOT EXISTS reel_views (reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, viewed_at INTEGER NOT NULL, PRIMARY KEY (reel_id, user_id)); CREATE TABLE IF NOT EXISTS reel_promotions (reel_id INTEGER PRIMARY KEY, extra_views INTEGER NOT NULL DEFAULT 0, updated_by INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS reel_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(reel_id, user_id)); CREATE INDEX IF NOT EXISTS reels_feed_idx ON reels(status, created_at DESC); CREATE INDEX IF NOT EXISTS reel_comments_idx ON reel_comments(reel_id, id);");


try { db.exec("ALTER TABLE reels ADD COLUMN category TEXT NOT NULL DEFAULT 'Other'"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }
try { db.exec("ALTER TABLE reels ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 1"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }
try { db.exec("ALTER TABLE reels ADD COLUMN hide_like_count INTEGER NOT NULL DEFAULT 0"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }

db.exec("CREATE TABLE IF NOT EXISTS reel_interest_events (user_id INTEGER NOT NULL, reel_id INTEGER NOT NULL, category TEXT NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(user_id, reel_id, event)); CREATE INDEX IF NOT EXISTS reel_interest_user_idx ON reel_interest_events(user_id, category);");
const REEL_CATEGORIES = ["Comedy", "Gaming", "Sports", "Music", "Education", "Pets", "Food", "Lifestyle", "Other"];
db.exec("CREATE TABLE IF NOT EXISTS creator_follows (follower_id INTEGER NOT NULL, creator_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (follower_id, creator_id), CHECK (follower_id <> creator_id)); CREATE INDEX IF NOT EXISTS creator_follows_creator_idx ON creator_follows(creator_id, follower_id);");
function safeCategory(value) { return REEL_CATEGORIES.includes(value) ? value : "Other"; }

function publicReel(row, viewerId) {
  const totalLikes = db.prepare("SELECT COUNT(*) AS n FROM reel_likes WHERE reel_id = ?").get(row.id).n;
  const likes = row.hide_like_count ? null : totalLikes;
  const comments = db.prepare("SELECT COUNT(*) AS n FROM reel_comments WHERE reel_id = ?").get(row.id).n;
  const dislikes = db.prepare("SELECT COUNT(*) AS n FROM reel_dislikes WHERE reel_id = ?").get(row.id).n;
  const views = db.prepare("SELECT COUNT(*) AS n FROM reel_views WHERE reel_id = ?").get(row.id).n;
  const promo = db.prepare("SELECT extra_views FROM reel_promotions WHERE reel_id = ?").get(row.id);
  return {
    id: row.id,
    creatorId: row.user_id,
    videoUrl: row.video_url,
    caption: row.caption,
    category: row.category || "Other",
    creator: row.username,
    createdAt: row.created_at,
    likes,
    hideLikeCount: Boolean(row.hide_like_count),
    commentsEnabled: row.comments_enabled !== 0,
    dislikes,
    comments,
    views,
    promotionalViews: promo ? promo.extra_views : 0,
    liked: Boolean(db.prepare("SELECT 1 FROM reel_likes WHERE reel_id = ? AND user_id = ?").get(row.id, viewerId)),
    disliked: Boolean(db.prepare("SELECT 1 FROM reel_dislikes WHERE reel_id = ? AND user_id = ?").get(row.id, viewerId)),
    saved: Boolean(db.prepare("SELECT 1 FROM reel_saves WHERE reel_id = ? AND user_id = ?").get(row.id, viewerId)),
    following: Boolean(db.prepare("SELECT 1 FROM creator_follows WHERE follower_id = ? AND creator_id = ?").get(viewerId, row.user_id)),
    isOwner: row.username.toLowerCase() === String(process.env.OWNER_USERNAME || "Owner-Deepanshu").toLowerCase()
  };
}

function findReel(id) {
  return db.prepare("SELECT r.*, u.username FROM reels r JOIN users u ON u.id = r.user_id WHERE r.id = ? AND r.status = 'published'").get(id);
}

router.get("/api/creator-studio/overview", requireAuth, (req, res) => {
  const userId = req.session.user.id;
  const summary = db.prepare("SELECT COUNT(*) AS reels, COALESCE(SUM((SELECT COUNT(*) FROM reel_views v WHERE v.reel_id = r.id)),0) AS views, COALESCE(SUM((SELECT COUNT(*) FROM reel_likes l WHERE l.reel_id = r.id)),0) AS likes, COALESCE(SUM((SELECT COUNT(*) FROM reel_dislikes d WHERE d.reel_id = r.id)),0) AS dislikes, COALESCE(SUM((SELECT COUNT(*) FROM reel_comments c WHERE c.reel_id = r.id)),0) AS comments FROM reels r WHERE r.user_id = ? AND r.status = 'published'").get(userId);
  const followers = db.prepare("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id = ?").get(userId).n;
  const videos = db.prepare("SELECT r.id, r.caption, r.category, r.created_at, r.comments_enabled, r.hide_like_count, (SELECT COUNT(*) FROM reel_views v WHERE v.reel_id = r.id) AS views, (SELECT COUNT(*) FROM reel_likes l WHERE l.reel_id = r.id) AS likes, (SELECT COUNT(*) FROM reel_dislikes d WHERE d.reel_id = r.id) AS dislikes, (SELECT COUNT(*) FROM reel_comments c WHERE c.reel_id = r.id) AS comments FROM reels r WHERE r.user_id = ? AND r.status = 'published' ORDER BY r.created_at DESC LIMIT 100").all(userId);
  const since = Date.now() - 6 * 86400000;
  const dailyViews = db.prepare("SELECT date(viewed_at / 1000, 'unixepoch') AS day, COUNT(*) AS views FROM reel_views v JOIN reels r ON r.id = v.reel_id WHERE r.user_id = ? AND v.viewed_at >= ? GROUP BY day ORDER BY day").all(userId, since);
  const recentComments = db.prepare("SELECT c.id, c.text, c.created_at, c.reel_id, r.caption, u.username FROM reel_comments c JOIN reels r ON r.id = c.reel_id JOIN users u ON u.id = c.user_id WHERE r.user_id = ? ORDER BY c.created_at DESC LIMIT 100").all(userId);
  const categories = db.prepare("SELECT COALESCE(r.category,'Other') AS category, COUNT(*) AS reels, COALESCE(SUM((SELECT COUNT(*) FROM reel_views v WHERE v.reel_id = r.id)),0) AS views FROM reels r WHERE r.user_id = ? AND r.status = 'published' GROUP BY r.category ORDER BY views DESC").all(userId);
  res.json({ summary: { ...summary, followers }, videos, dailyViews, recentComments, categories });
});

router.post("/api/creator-studio/reels/:id/settings", requireAuth, (req, res) => {
  const reelId = Number(req.params.id);
  if (!Number.isSafeInteger(reelId) || reelId < 1) return res.status(400).json({ error: "Invalid Reel." });
  const reel = db.prepare("SELECT id FROM reels WHERE id = ? AND user_id = ? AND status = 'published'").get(reelId, req.session.user.id);
  if (!reel) return res.status(404).json({ error: "Reel not found on your channel." });
  const commentsEnabled = req.body.commentsEnabled === true;
  const hideLikeCount = req.body.hideLikeCount === true;
  db.prepare("UPDATE reels SET comments_enabled = ?, hide_like_count = ? WHERE id = ? AND user_id = ?").run(commentsEnabled ? 1 : 0, hideLikeCount ? 1 : 0, reelId, req.session.user.id);
  res.json({ message: "Reel settings saved.", commentsEnabled, hideLikeCount });
});

router.delete("/api/creator-studio/comments/:id", requireAuth, (req, res) => {
  const commentId = Number(req.params.id);
  if (!Number.isSafeInteger(commentId) || commentId < 1) return res.status(400).json({ error: "Invalid comment." });
  const comment = db.prepare("SELECT c.id, r.user_id AS creator_id FROM reel_comments c JOIN reels r ON r.id = c.reel_id WHERE c.id = ?").get(commentId);
  if (!comment || comment.creator_id !== req.session.user.id) return res.status(404).json({ error: "Comment not found on your content." });
  db.prepare("DELETE FROM reel_comments WHERE id = ?").run(commentId);
  res.json({ message: "Comment deleted." });
});

router.delete("/api/creator-studio/reels/:id", requireAuth, (req, res) => {
  const reelId = Number(req.params.id);
  if (!Number.isSafeInteger(reelId) || reelId < 1) return res.status(400).json({ error: "Invalid Reel." });
  const reel = db.prepare("SELECT id FROM reels WHERE id = ? AND user_id = ? AND status = 'published'").get(reelId, req.session.user.id);
  if (!reel) return res.status(404).json({ error: "Reel not found on your channel." });
  db.prepare("UPDATE reels SET status = 'deleted_by_creator' WHERE id = ? AND user_id = ?").run(reelId, req.session.user.id);
  res.json({ message: "Reel removed from your public channel." });
});

router.get("/api/reels", requireAuth, (req, res) => {
  const mode = ["explore", "following", "saved"].includes(req.query.feed) ? req.query.feed : "for-you";
  let rows;
  if (mode === "following") {
    rows = db.prepare("SELECT r.*, u.username FROM reels r JOIN users u ON u.id = r.user_id JOIN creator_follows f ON f.creator_id = r.user_id AND f.follower_id = ? WHERE r.status = 'published' ORDER BY r.created_at DESC LIMIT 100").all(req.session.user.id);
  } else if (mode === "saved") {
    rows = db.prepare("SELECT r.*, u.username FROM reels r JOIN users u ON u.id = r.user_id JOIN reel_saves s ON s.reel_id = r.id WHERE s.user_id = ? AND r.status = 'published' ORDER BY s.created_at DESC LIMIT 100").all(req.session.user.id);
  } else if (mode === "explore") {
    rows = db.prepare("SELECT r.*, u.username FROM reels r JOIN users u ON u.id = r.user_id WHERE r.status = 'published' ORDER BY r.created_at DESC LIMIT 100").all();
  } else {
    rows = db.prepare("SELECT r.*, u.username, COALESCE((SELECT SUM(CASE e.event WHEN 'view' THEN 1 WHEN 'like' THEN 4 WHEN 'save' THEN 5 WHEN 'not_interested' THEN -8 ELSE 0 END) FROM reel_interest_events e WHERE e.user_id = ? AND e.category = r.category), 0) AS interest_score FROM reels r JOIN users u ON u.id = r.user_id WHERE r.status = 'published' ORDER BY interest_score DESC, r.created_at DESC LIMIT 100").all(req.session.user.id);
  }
  res.json({ feed: mode, reels: rows.map(row => publicReel(row, req.session.user.id)) });
});

router.post("/api/reels", requireAuth, (req, res) => {
  const videoUrl = typeof req.body.videoUrl === "string" ? req.body.videoUrl.trim() : "";
  if (req.body.rightsConfirmed !== true) return res.status(400).json({ error: "Confirm that you own this video or have permission to use it." });
  const caption = typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 300) : "";
  const category = safeCategory(req.body.category);
  let parsed;
  try { parsed = new URL(videoUrl); } catch { return res.status(400).json({ error: "Enter a valid video URL." }); }
  if (parsed.protocol !== "https:" || !["mp4", "webm", "ogg"].includes(parsed.pathname.split(".").pop().toLowerCase())) {
    return res.status(400).json({ error: "Use a public HTTPS MP4, WebM, or OGG video link." });
  }
  const result = db.prepare("INSERT INTO reels (user_id, video_url, caption, created_at, status, category) VALUES (?, ?, ?, ?, 'published', ?)").run(req.session.user.id, videoUrl, caption, Date.now(), category);
  res.status(201).json({ message: "Reel published!", id: result.lastInsertRowid });
});

router.get("/api/reels/following", requireAuth, (req, res) => {
  const creators = db.prepare("SELECT u.id, u.username, COUNT(r.id) AS reel_count FROM creator_follows f JOIN users u ON u.id = f.creator_id LEFT JOIN reels r ON r.user_id = u.id AND r.status = 'published' WHERE f.follower_id = ? GROUP BY u.id, u.username ORDER BY u.username COLLATE NOCASE").all(req.session.user.id);
  res.json({ creators });
});

router.post("/api/creators/:id/follow", requireAuth, (req, res) => {
  const creatorId = Number(req.params.id);
  if (!Number.isSafeInteger(creatorId) || creatorId < 1) return res.status(400).json({ error: "Invalid creator." });
  if (creatorId === req.session.user.id) return res.status(400).json({ error: "You cannot follow your own account." });
  const creator = db.prepare("SELECT id, username FROM users WHERE id = ?").get(creatorId);
  if (!creator) return res.status(404).json({ error: "Creator not found." });
  const existing = db.prepare("SELECT 1 FROM creator_follows WHERE follower_id = ? AND creator_id = ?").get(req.session.user.id, creatorId);
  if (existing) db.prepare("DELETE FROM creator_follows WHERE follower_id = ? AND creator_id = ?").run(req.session.user.id, creatorId);
  else db.prepare("INSERT INTO creator_follows (follower_id, creator_id, created_at) VALUES (?, ?, ?)").run(req.session.user.id, creatorId, Date.now());
  const followers = db.prepare("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id = ?").get(creatorId).n;
  res.json({ following: !existing, followers, username: creator.username });
});

router.get("/api/creators/:id", requireAuth, (req, res) => {
  const creatorId = Number(req.params.id);
  const creator = db.prepare("SELECT id, username FROM users WHERE id = ?").get(creatorId);
  if (!creator) return res.status(404).json({ error: "Creator not found." });
  const followers = db.prepare("SELECT COUNT(*) AS n FROM creator_follows WHERE creator_id = ?").get(creatorId).n;
  const reelCount = db.prepare("SELECT COUNT(*) AS n FROM reels WHERE user_id = ? AND status = 'published'").get(creatorId).n;
  const following = Boolean(db.prepare("SELECT 1 FROM creator_follows WHERE follower_id = ? AND creator_id = ?").get(req.session.user.id, creatorId));
  res.json({ creator, followers, reelCount, following, isMe: creatorId === req.session.user.id });
});

router.post("/api/reels/:id/like", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  const existing = db.prepare("SELECT 1 FROM reel_likes WHERE reel_id = ? AND user_id = ?").get(reel.id, req.session.user.id);
  if (existing) db.prepare("DELETE FROM reel_likes WHERE reel_id = ? AND user_id = ?").run(reel.id, req.session.user.id);
  else {
    db.prepare("DELETE FROM reel_dislikes WHERE reel_id = ? AND user_id = ?").run(reel.id, req.session.user.id);
    db.prepare("INSERT INTO reel_likes (reel_id, user_id, created_at) VALUES (?, ?, ?)").run(reel.id, req.session.user.id, Date.now());
    db.prepare("INSERT OR IGNORE INTO reel_interest_events (user_id, reel_id, category, event, created_at) VALUES (?, ?, ?, 'like', ?)").run(req.session.user.id, reel.id, reel.category || "Other", Date.now());
  }
  res.json({ liked: !existing, likes: reel.hide_like_count ? null : db.prepare("SELECT COUNT(*) AS n FROM reel_likes WHERE reel_id = ?").get(reel.id).n, dislikes: db.prepare("SELECT COUNT(*) AS n FROM reel_dislikes WHERE reel_id = ?").get(reel.id).n });
});

router.post("/api/reels/:id/dislike", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  const existing = db.prepare("SELECT 1 FROM reel_dislikes WHERE reel_id = ? AND user_id = ?").get(reel.id, req.session.user.id);
  if (existing) db.prepare("DELETE FROM reel_dislikes WHERE reel_id = ? AND user_id = ?").run(reel.id, req.session.user.id);
  else {
    db.prepare("DELETE FROM reel_likes WHERE reel_id = ? AND user_id = ?").run(reel.id, req.session.user.id);
    db.prepare("INSERT INTO reel_dislikes (reel_id, user_id, created_at) VALUES (?, ?, ?)").run(reel.id, req.session.user.id, Date.now());
  }
  res.json({ disliked: !existing, likes: reel.hide_like_count ? null : db.prepare("SELECT COUNT(*) AS n FROM reel_likes WHERE reel_id = ?").get(reel.id).n, dislikes: db.prepare("SELECT COUNT(*) AS n FROM reel_dislikes WHERE reel_id = ?").get(reel.id).n });
});
router.post("/api/reels/:id/save", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  const existing = db.prepare("SELECT 1 FROM reel_saves WHERE reel_id = ? AND user_id = ?").get(reel.id, req.session.user.id);
  if (existing) db.prepare("DELETE FROM reel_saves WHERE reel_id = ? AND user_id = ?").run(reel.id, req.session.user.id);
  else { db.prepare("INSERT INTO reel_saves (reel_id, user_id, created_at) VALUES (?, ?, ?)").run(reel.id, req.session.user.id, Date.now()); db.prepare("INSERT OR IGNORE INTO reel_interest_events (user_id, reel_id, category, event, created_at) VALUES (?, ?, ?, 'save', ?)").run(req.session.user.id, reel.id, reel.category || "Other", Date.now()); }
  res.json({ saved: !existing });
});

router.post("/api/reels/:id/view", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  const viewed = db.prepare("INSERT OR IGNORE INTO reel_views (reel_id, user_id, viewed_at) VALUES (?, ?, ?)").run(reel.id, req.session.user.id, Date.now());
  if (viewed.changes) db.prepare("INSERT OR IGNORE INTO reel_interest_events (user_id, reel_id, category, event, created_at) VALUES (?, ?, ?, 'view', ?)").run(req.session.user.id, reel.id, reel.category || "Other", Date.now());
  res.json({ views: db.prepare("SELECT COUNT(*) AS n FROM reel_views WHERE reel_id = ?").get(reel.id).n });
});


router.post("/api/reels/:id/not-interested", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  db.prepare("INSERT OR IGNORE INTO reel_interest_events (user_id, reel_id, category, event, created_at) VALUES (?, ?, ?, 'not_interested', ?)").run(req.session.user.id, reel.id, reel.category || "Other", Date.now());
  res.json({ message: "We'll recommend fewer Reels in this category." });
});

router.get("/api/reels/:id/comments", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  if (reel.comments_enabled === 0) return res.json({ comments: [], disabled: true });
  const comments = db.prepare("SELECT c.id, c.text, c.created_at, u.username FROM reel_comments c JOIN users u ON u.id = c.user_id WHERE c.reel_id = ? ORDER BY c.id DESC LIMIT 100").all(reel.id);
  res.json({ comments });
});

router.post("/api/reels/:id/comments", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  const text = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 500) : "";
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  if (reel.comments_enabled === 0) return res.status(403).json({ error: "Comments are turned off for this Reel." });
  if (!text) return res.status(400).json({ error: "Write a comment first." });
  const result = db.prepare("INSERT INTO reel_comments (reel_id, user_id, text, created_at) VALUES (?, ?, ?, ?)").run(reel.id, req.session.user.id, text, Date.now());
  res.status(201).json({ id: result.lastInsertRowid, message: "Comment added." });
});

router.post("/api/reels/:id/report", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  const reason = typeof req.body.reason === "string" ? req.body.reason.trim().slice(0, 100) : "";
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  if (!reason) return res.status(400).json({ error: "Choose a report reason." });
  try {
    db.prepare("INSERT INTO reel_reports (reel_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)").run(reel.id, req.session.user.id, reason, Date.now());
  } catch {
    return res.status(409).json({ error: "You already reported this reel." });
  }
  res.json({ message: "Report received for review." });
});


function isChatSpaceOwner(userId) {
  const owner = db.prepare("SELECT username FROM users WHERE id = ?").get(userId);
  return Boolean(owner && owner.username.toLowerCase() === String(process.env.OWNER_USERNAME || "Owner-Deepanshu").toLowerCase());
}

try { db.exec("ALTER TABLE reel_reports ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }
try { db.exec("ALTER TABLE reel_reports ADD COLUMN reviewed_at INTEGER"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }
try { db.exec("ALTER TABLE reel_reports ADD COLUMN reviewed_by INTEGER"); } catch (error) { if (!String(error.message).includes("duplicate column")) throw error; }

db.exec("CREATE TABLE IF NOT EXISTS copyright_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, reel_id INTEGER NOT NULL, reporter_id INTEGER NOT NULL, claimant_name TEXT NOT NULL, contact TEXT NOT NULL, work_description TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, reviewed_at INTEGER, reviewed_by INTEGER); CREATE INDEX IF NOT EXISTS copyright_claims_status_idx ON copyright_claims(status, created_at DESC);");

router.post("/api/reels/:id/copyright-report", requireAuth, (req, res) => {
  const reel = findReel(Number(req.params.id));
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  const claimantName = typeof req.body.claimantName === "string" ? req.body.claimantName.trim().slice(0, 100) : "";
  const contact = typeof req.body.contact === "string" ? req.body.contact.trim().slice(0, 200) : "";
  const workDescription = typeof req.body.workDescription === "string" ? req.body.workDescription.trim().slice(0, 500) : "";
  const details = typeof req.body.details === "string" ? req.body.details.trim().slice(0, 1500) : "";
  if (!claimantName || !contact || !workDescription || !details) return res.status(400).json({ error: "Complete all copyright report fields." });
  if (reel.user_id === req.session.user.id) return res.status(400).json({ error: "You cannot file a copyright claim against your own Reel." });
  const recent = db.prepare("SELECT id FROM copyright_claims WHERE reel_id = ? AND reporter_id = ? AND status = 'pending'").get(reel.id, req.session.user.id);
  if (recent) return res.status(409).json({ error: "You already have a pending claim for this Reel." });
  db.prepare("INSERT INTO copyright_claims (reel_id, reporter_id, claimant_name, contact, work_description, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(reel.id, req.session.user.id, claimantName, contact, workDescription, details, Date.now());
  res.status(201).json({ message: "Copyright claim submitted for review. The Reel is not automatically removed." });
});

router.get("/api/owner/copyright-claims", requireAuth, (req, res) => {
  if (!isChatSpaceOwner(req.session.user.id)) return res.status(403).json({ error: "Owner access only." });
  const claims = db.prepare("SELECT c.*, r.caption, r.video_url, u.username AS creator FROM copyright_claims c JOIN reels r ON r.id = c.reel_id JOIN users u ON u.id = r.user_id ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC LIMIT 200").all();
  res.json({ claims });
});

router.post("/api/owner/copyright-claims/:id/review", requireAuth, (req, res) => {
  if (!isChatSpaceOwner(req.session.user.id)) return res.status(403).json({ error: "Owner access only." });
  const action = req.body.action;
  if (!["remove", "reject", "restore"].includes(action)) return res.status(400).json({ error: "Choose a valid review action." });
  const claim = db.prepare("SELECT * FROM copyright_claims WHERE id = ?").get(Number(req.params.id));
  if (!claim) return res.status(404).json({ error: "Claim not found." });
  if (action === "remove") {
    db.prepare("UPDATE reels SET status = 'removed_copyright' WHERE id = ?").run(claim.reel_id);
    db.prepare("UPDATE copyright_claims SET status = 'accepted', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(Date.now(), req.session.user.id, claim.id);
  } else if (action === "reject") {
    db.prepare("UPDATE copyright_claims SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(Date.now(), req.session.user.id, claim.id);
  } else {
    db.prepare("UPDATE reels SET status = 'published' WHERE id = ?").run(claim.reel_id);
    db.prepare("UPDATE copyright_claims SET status = 'restored', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(Date.now(), req.session.user.id, claim.id);
  }
  res.json({ message: "Copyright review action saved." });
});

router.get("/api/owner/reel-reports", requireAuth, (req, res) => {
  if (!isChatSpaceOwner(req.session.user.id)) return res.status(403).json({ error: "Owner access only." });
  const reports = db.prepare("SELECT rr.*, r.caption, r.video_url, r.status AS reel_status, creator.username AS creator, reporter.username AS reporter FROM reel_reports rr JOIN reels r ON r.id = rr.reel_id JOIN users creator ON creator.id = r.user_id JOIN users reporter ON reporter.id = rr.user_id ORDER BY CASE rr.status WHEN 'pending' THEN 0 ELSE 1 END, rr.created_at DESC LIMIT 200").all();
  res.json({ reports });
});

router.post("/api/owner/reel-reports/:id/review", requireAuth, (req, res) => {
  if (!isChatSpaceOwner(req.session.user.id)) return res.status(403).json({ error: "Owner access only." });
  const action = req.body.action;
  if (!["dismiss", "remove"].includes(action)) return res.status(400).json({ error: "Choose dismiss or remove." });
  const report = db.prepare("SELECT * FROM reel_reports WHERE id = ?").get(Number(req.params.id));
  if (!report) return res.status(404).json({ error: "Report not found." });
  if (action === "remove") db.prepare("UPDATE reels SET status = 'removed_report' WHERE id = ?").run(report.reel_id);
  db.prepare("UPDATE reel_reports SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(action === "remove" ? "actioned" : "dismissed", Date.now(), req.session.user.id, report.id);
  res.json({ message: action === "remove" ? "Reel removed after review." : "Report dismissed." });
});

router.post("/api/owner/reels/:id/promotional-views", requireAuth, (req, res) => {
  const owner = db.prepare("SELECT username FROM users WHERE id = ?").get(req.session.user.id);
  const ownerName = String(process.env.OWNER_USERNAME || "Owner-Deepanshu").toLowerCase();
  if (!owner || owner.username.toLowerCase() !== ownerName) return res.status(403).json({ error: "Owner access only." });
  const reel = findReel(Number(req.params.id));
  const amount = Number(req.body.amount);
  if (!reel) return res.status(404).json({ error: "Reel not found." });
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 10000000) return res.status(400).json({ error: "Enter a whole number from 0 to 10,000,000." });
  db.prepare("INSERT INTO reel_promotions (reel_id, extra_views, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(reel_id) DO UPDATE SET extra_views = excluded.extra_views, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(reel.id, amount, req.session.user.id, Date.now());
  res.json({ promotionalViews: amount, message: "Promotional views updated. They remain separate from real views." });
});


// CHATSPACE STORIES — photo stories expire automatically after 24 hours.
const storyImageUpload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => cb(null, "chatspace-story-" + crypto.randomBytes(16).toString("hex") + path.extname(file.originalname).slice(0, 10))
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.mimetype)) {
      return cb(new Error("Choose a JPG, PNG, WEBP or GIF image."));
    }
    cb(null, true);
  }
});

db.exec("CREATE TABLE IF NOT EXISTS stories (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, image_url TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS stories_expiry_idx ON stories(expires_at DESC); CREATE TABLE IF NOT EXISTS story_views (story_id INTEGER NOT NULL, user_id INTEGER NOT NULL, viewed_at INTEGER NOT NULL, PRIMARY KEY(story_id,user_id));");

router.get("/api/stories/status", requireAuth, (req, res) => {
  const uploadReady = [process.env.CLOUDINARY_CLOUD_NAME, process.env.CLOUDINARY_API_KEY, process.env.CLOUDINARY_API_SECRET]
    .every(value => typeof value === "string" && value.trim());
  res.json({
    uploadReady,
    maxFileBytes: 10 * 1024 * 1024,
    message: uploadReady ? "Photo uploads are ready." : "Photo uploads need Cloudinary Cloud Name, API Key and API Secret in Render."
  });
});

router.get("/api/stories", requireAuth, (req, res) => {
  const now = Date.now();
  const stories = db.prepare("SELECT s.id, s.user_id AS creatorId, s.image_url AS imageUrl, s.caption, s.created_at AS createdAt, s.expires_at AS expiresAt, u.username AS creator, (SELECT COUNT(*) FROM story_views v WHERE v.story_id = s.id) AS views, EXISTS(SELECT 1 FROM story_views v WHERE v.story_id = s.id AND v.user_id = ?) AS viewed FROM stories s JOIN users u ON u.id = s.user_id WHERE s.expires_at > ? ORDER BY s.created_at DESC LIMIT 200").all(req.session.user.id, now);
  res.json({ stories });
});

router.post("/api/stories/upload", requireAuth, (req, res) => {
  if (![process.env.CLOUDINARY_CLOUD_NAME, process.env.CLOUDINARY_API_KEY, process.env.CLOUDINARY_API_SECRET].every(value => typeof value === "string" && value.trim())) {
    return res.status(503).json({ error: "Photo uploads are not configured. Check Cloudinary settings in Render." });
  }
  storyImageUpload.single("image")(req, res, async err => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Story image must be 10 MB or smaller." : err.message });
    if (!req.file) return res.status(400).json({ error: "Choose an image first." });
    cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
    try {
      const uploaded = await cloudinary.uploader.upload(req.file.path, { folder: "chatspace/stories", resource_type: "image" });
      if (!uploaded?.secure_url) throw new Error("Cloudinary did not return an image URL.");
      const now = Date.now();
      const caption = typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 180) : "";
      const result = db.prepare("INSERT INTO stories (user_id,image_url,caption,created_at,expires_at) VALUES (?,?,?,?,?)").run(req.session.user.id, uploaded.secure_url, caption, now, now + 24 * 60 * 60 * 1000);
      res.status(201).json({ message: "Your story is live for 24 hours!", id: result.lastInsertRowid });
    } catch (error) {
      console.error("Story upload error:", error.message, "Cloudinary status:", error.http_code || error.statusCode || "unknown");
      const code = Number(error.http_code || error.statusCode || 0);
      if (code === 401 || code === 403) {
        return res.status(502).json({ error: "Cloudinary rejected the credentials. Check CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in Render." });
      }
      if (code === 400) {
        return res.status(502).json({ error: "Cloudinary could not process this image. Try a JPG or PNG under 10 MB." });
      }
      res.status(502).json({ error: "Cloudinary upload failed. Check the Cloudinary account and Render logs, then try again." });
    } finally {
      if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
    }
  });
});

router.post("/api/stories/:id/view", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid story." });
  const story = db.prepare("SELECT id FROM stories WHERE id = ? AND expires_at > ?").get(id, Date.now());
  if (!story) return res.status(404).json({ error: "This story has expired." });
  db.prepare("INSERT INTO story_views (story_id,user_id,viewed_at) VALUES (?,?,?) ON CONFLICT(story_id,user_id) DO UPDATE SET viewed_at=excluded.viewed_at").run(id, req.session.user.id, Date.now());
  res.json({ message: "Story viewed." });
});

router.delete("/api/stories/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid story." });
  const result = db.prepare("DELETE FROM stories WHERE id = ? AND user_id = ?").run(id, req.session.user.id);
  if (!result.changes) return res.status(404).json({ error: "Your story was not found." });
  db.prepare("DELETE FROM story_views WHERE story_id = ?").run(id);
  res.json({ message: "Story deleted." });
});

module.exports = router;
