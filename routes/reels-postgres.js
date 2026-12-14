"use strict";

const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const { requireAuth } = require("../auth-postgres");
const { queryOne } = require("../postgres");
const reels = require("../repositories/reels");
const stories = require("../repositories/stories");

const router = express.Router();
const CATEGORIES = ["Comedy", "Gaming", "Sports", "Music", "Education", "Pets", "Food", "Lifestyle", "Other"];
const safeCategory = value => CATEGORIES.includes(value) ? value : "Other";
const positiveId = value => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const cloudinaryReady = () => [process.env.CLOUDINARY_CLOUD_NAME, process.env.CLOUDINARY_API_KEY, process.env.CLOUDINARY_API_SECRET]
  .every(value => typeof value === "string" && value.trim());
function configureCloudinary() {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}
function uploadError(res, error, kind) {
  const code = Number(error.http_code || error.statusCode || 0);
  console.error(kind + " upload error:", error.message);
  if (code === 401 || code === 403) return res.status(502).json({ error: "Cloudinary rejected the credentials. Check its environment variables in Render." });
  if (code === 400) return res.status(502).json({ error: "Cloudinary could not process this file. Try a supported format." });
  return res.status(502).json({ error: "Cloudinary upload failed. Check the Cloudinary account and try again." });
}
function makeUpload(prefix, maxBytes, allowedTypes, extensionLimit = 10) {
  return multer({
    storage: multer.diskStorage({
      destination: os.tmpdir(),
      filename: (req, file, cb) => cb(null, prefix + crypto.randomBytes(16).toString("hex") + path.extname(file.originalname).slice(0, extensionLimit))
    }),
    limits: { fileSize: maxBytes, files: 1 },
    fileFilter: (req, file, cb) => allowedTypes.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error("Choose a supported file format."))
  });
}
const videoUpload = makeUpload("chatspace-reel-", 500 * 1024 * 1024,
  ["video/mp4", "video/webm", "video/ogg", "video/quicktime"]);
const storyUpload = makeUpload("chatspace-story-", 10 * 1024 * 1024,
  ["image/jpeg", "image/png", "image/webp", "image/gif"]);

router.get("/api/creator-studio/overview", requireAuth, async (req, res) => {
  try { res.json(await reels.creatorOverview(Number(req.session.user.id))); }
  catch (error) { console.error("Creator overview error:", error.message); res.status(500).json({ error: "Could not load creator analytics." }); }
});

router.post("/api/creator-studio/reels/:id/settings", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid Reel." });
  const commentsEnabled = req.body?.commentsEnabled === true;
  const hideLikeCount = req.body?.hideLikeCount === true;
  try {
    const saved = await reels.setReelSettings(id, Number(req.session.user.id), commentsEnabled, hideLikeCount);
    if (!saved) return res.status(404).json({ error: "Reel not found on your channel." });
    res.json({ message: "Reel settings saved.", commentsEnabled, hideLikeCount });
  } catch (error) { console.error("Reel settings error:", error.message); res.status(500).json({ error: "Could not save Reel settings." }); }
});

router.delete("/api/creator-studio/comments/:id", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid comment." });
  try {
    const removed = await reels.deleteCreatorComment(id, Number(req.session.user.id));
    if (!removed) return res.status(404).json({ error: "Comment not found on your content." });
    res.json({ message: "Comment deleted." });
  } catch (error) { console.error("Creator comment delete error:", error.message); res.status(500).json({ error: "Could not delete comment." }); }
});

router.delete("/api/creator-studio/reels/:id", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid Reel." });
  try {
    const removed = await reels.softDeleteReel(id, Number(req.session.user.id));
    if (!removed) return res.status(404).json({ error: "Reel not found on your channel." });
    res.json({ message: "Reel removed from your public channel." });
  } catch (error) { console.error("Creator Reel delete error:", error.message); res.status(500).json({ error: "Could not remove Reel." }); }
});

router.get("/api/reels", requireAuth, async (req, res) => {
  const mode = ["explore", "following", "saved"].includes(req.query.feed) ? req.query.feed : "for-you";
  try {
    const rows = await reels.listFeed(Number(req.session.user.id), mode, 100);
    const feed = await Promise.all(rows.map(row => reels.serializeReel(row, Number(req.session.user.id))));
    res.json({ feed: mode, reels: feed });
  } catch (error) { console.error("Reels feed error:", error.message); res.status(500).json({ error: "Could not load Reels." }); }
});

router.post("/api/reels", requireAuth, async (req, res) => {
  const videoUrl = typeof req.body?.videoUrl === "string" ? req.body.videoUrl.trim() : "";
  if (req.body?.rightsConfirmed !== true) return res.status(400).json({ error: "Confirm that you own this video or have permission to use it." });
  let parsed;
  try { parsed = new URL(videoUrl); } catch { return res.status(400).json({ error: "Enter a valid video URL." }); }
  if (parsed.protocol !== "https:" || !["mp4", "webm", "ogg"].includes(parsed.pathname.split(".").pop().toLowerCase())) {
    return res.status(400).json({ error: "Use a public HTTPS MP4, WebM, or OGG video link." });
  }
  try {
    const row = await reels.createReel(Number(req.session.user.id), videoUrl, typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 300) : "", safeCategory(req.body.category));
    res.status(201).json({ message: "Reel published!", id: Number(row.id) });
  } catch (error) { console.error("Publish Reel error:", error.message); res.status(500).json({ error: "Could not publish this Reel." }); }
});

router.post("/api/reels/upload", requireAuth, (req, res) => {
  if (!cloudinaryReady()) return res.status(503).json({ error: "Video uploads are not configured. Check all three Cloudinary environment variables in Render." });
  videoUpload.single("video")(req, res, async error => {
    if (error) return res.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "Video must be 500 MB or smaller." : error.message });
    if (!req.file) return res.status(400).json({ error: "Choose a video first." });
    if (req.body.rightsConfirmed !== "true") {
      fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: "Confirm that you own this video or have permission to use it." });
    }
    configureCloudinary();
    let uploadedAsset = null;
    try {
      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_chunked_stream({ resource_type: "video", folder: "chatspace/reels", chunk_size: 20000000 },
          (err, result) => err ? reject(err) : resolve(result));
        fs.createReadStream(req.file.path).on("error", reject).pipe(stream);
      });
      if (!uploaded?.secure_url || !uploaded?.public_id) throw new Error("Cloudinary did not return a complete video asset.");
      uploadedAsset = uploaded;
      const duration = Number(uploaded.duration);
      // Fail closed if the provider omits duration: never publish an unchecked Reel.
      if (!Number.isFinite(duration) || duration <= 0) throw new Error("Cloudinary did not return a valid video duration.");
      if (duration > 90) {
        await cloudinary.uploader.destroy(uploaded.public_id, { resource_type: "video" }).catch(() => {});
        uploadedAsset = null;
        return res.status(400).json({ error: "Reels can be no longer than 1 minute 30 seconds." });
      }
      const row = await reels.createReel(Number(req.session.user.id), uploaded.secure_url,
        typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 300) : "", safeCategory(req.body.category));
      uploadedAsset = null; // The database now owns the reference to this persistent asset.
      res.status(201).json({ message: "Reel uploaded!", id: Number(row.id) });
    } catch (err) {
      if (uploadedAsset?.public_id) {
        await cloudinary.uploader.destroy(uploadedAsset.public_id, { resource_type: "video" }).catch(() => {});
      }
      uploadError(res, err, "Reel");
    } finally { fs.promises.unlink(req.file.path).catch(() => {}); }
  });
});

router.get("/api/reels/following", requireAuth, async (req, res) => {
  try { res.json({ creators: await reels.listFollowing(Number(req.session.user.id)) }); }
  catch (error) { console.error("Following list error:", error.message); res.status(500).json({ error: "Could not load followed creators." }); }
});

router.post("/api/creators/:id/follow", requireAuth, async (req, res) => {
  const creatorId = positiveId(req.params.id);
  const userId = Number(req.session.user.id);
  if (!creatorId) return res.status(400).json({ error: "Invalid creator." });
  if (creatorId === userId) return res.status(400).json({ error: "You cannot follow your own account." });
  try {
    const creator = await queryOne("SELECT id,username FROM users WHERE id=$1", [creatorId]);
    if (!creator) return res.status(404).json({ error: "Creator not found." });
    const result = await reels.toggleFollow(userId, creatorId);
    res.json({ ...result, username: creator.username });
  } catch (error) { console.error("Follow creator error:", error.message); res.status(500).json({ error: "Could not update follow." }); }
});

router.get("/api/creators/:id", requireAuth, async (req, res) => {
  const creatorId = positiveId(req.params.id);
  if (!creatorId) return res.status(400).json({ error: "Invalid creator." });
  try {
    const profile = await reels.creatorProfile(creatorId, Number(req.session.user.id));
    if (!profile) return res.status(404).json({ error: "Creator not found." });
    res.json({ ...profile, isMe: creatorId === Number(req.session.user.id) });
  } catch (error) { console.error("Creator profile error:", error.message); res.status(500).json({ error: "Could not load creator." }); }
});

async function loadReel(req, res) {
  const id = positiveId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid Reel." }); return null; }
  const reel = await reels.findReel(id);
  if (!reel) { res.status(404).json({ error: "Reel not found." }); return null; }
  return reel;
}
async function reactionCounts(reel, viewerId) {
  const row = await queryOne("SELECT (SELECT COUNT(*) FROM reel_likes WHERE reel_id=$1) AS likes,(SELECT COUNT(*) FROM reel_dislikes WHERE reel_id=$1) AS dislikes FROM reels WHERE id=$1", [reel.id]);
  return { likes: Number(reel.hide_like_count) ? null : Number(row.likes), dislikes: Number(row.dislikes) };
}

router.post("/api/reels/:id/like", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    const liked = await reels.toggleReaction("reel_likes", reel.id, Number(req.session.user.id), "reel_dislikes", "like", reel.category);
    res.json({ liked, ...(await reactionCounts(reel)) });
  } catch (error) { console.error("Reel like error:", error.message); res.status(500).json({ error: "Could not update like." }); }
});
router.post("/api/reels/:id/dislike", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    const disliked = await reels.toggleReaction("reel_dislikes", reel.id, Number(req.session.user.id), "reel_likes");
    res.json({ disliked, ...(await reactionCounts(reel)) });
  } catch (error) { console.error("Reel dislike error:", error.message); res.status(500).json({ error: "Could not update dislike." }); }
});
router.post("/api/reels/:id/save", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    const saved = await reels.toggleReaction("reel_saves", reel.id, Number(req.session.user.id), null, "save", reel.category);
    res.json({ saved });
  } catch (error) { console.error("Reel save error:", error.message); res.status(500).json({ error: "Could not save Reel." }); }
});
router.post("/api/reels/:id/view", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    res.json({ views: await reels.recordView(reel.id, Number(req.session.user.id), reel.category) });
  } catch (error) { console.error("Reel view error:", error.message); res.status(500).json({ error: "Could not record view." }); }
});
router.post("/api/reels/:id/not-interested", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    await reels.recordInterest(Number(req.session.user.id), reel.id, reel.category, "not_interested");
    res.json({ message: "We'll recommend fewer Reels in this category." });
  } catch (error) { console.error("Reel preference error:", error.message); res.status(500).json({ error: "Could not save preference." }); }
});
router.get("/api/reels/:id/comments", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    if (Number(reel.comments_enabled) === 0) return res.json({ comments: [], disabled: true });
    res.json({ comments: await reels.listComments(reel.id) });
  } catch (error) { console.error("Reel comments error:", error.message); res.status(500).json({ error: "Could not load comments." }); }
});
router.post("/api/reels/:id/comments", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    if (Number(reel.comments_enabled) === 0) return res.status(403).json({ error: "Comments are turned off for this Reel." });
    const comment = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 500) : "";
    if (!comment) return res.status(400).json({ error: "Write a comment first." });
    const saved = await reels.addComment(reel.id, Number(req.session.user.id), comment);
    res.status(201).json({ id: Number(saved.id), message: "Comment added." });
  } catch (error) { console.error("Add Reel comment error:", error.message); res.status(500).json({ error: "Could not add comment." }); }
});
router.post("/api/reels/:id/report", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 100) : "";
    if (!reason) return res.status(400).json({ error: "Choose a report reason." });
    const saved = await reels.reportReel(reel.id, Number(req.session.user.id), reason);
    if (!saved) return res.status(409).json({ error: "You already reported this Reel." });
    res.json({ message: "Report received for review." });
  } catch (error) { console.error("Reel report error:", error.message); res.status(500).json({ error: "Could not submit report." }); }
});
router.post("/api/reels/:id/copyright-report", requireAuth, async (req, res) => {
  try {
    const reel = await loadReel(req, res); if (!reel) return;
    const claim = {
      claimantName: typeof req.body?.claimantName === "string" ? req.body.claimantName.trim().slice(0, 100) : "",
      contact: typeof req.body?.contact === "string" ? req.body.contact.trim().slice(0, 200) : "",
      workDescription: typeof req.body?.workDescription === "string" ? req.body.workDescription.trim().slice(0, 500) : "",
      details: typeof req.body?.details === "string" ? req.body.details.trim().slice(0, 1500) : ""
    };
    if (!claim.claimantName || !claim.contact || !claim.workDescription || !claim.details) return res.status(400).json({ error: "Complete all copyright report fields." });
    if (Number(reel.user_id) === Number(req.session.user.id)) return res.status(400).json({ error: "You cannot file a copyright claim against your own Reel." });
    const pending = await queryOne("SELECT id FROM copyright_claims WHERE reel_id=$1 AND reporter_id=$2 AND status='pending'", [reel.id, req.session.user.id]);
    if (pending) return res.status(409).json({ error: "You already have a pending claim for this Reel." });
    await reels.createCopyrightClaim(reel.id, Number(req.session.user.id), claim);
    res.status(201).json({ message: "Copyright claim submitted for review. The Reel is not automatically removed." });
  } catch (error) { console.error("Copyright claim error:", error.message); res.status(500).json({ error: "Could not submit copyright claim." }); }
});

async function isOwner(userId) {
  // Never grant moderation privileges based on a public, user-selectable username.
  // Configure OWNER_USER_ID with the immutable PostgreSQL users.id for the owner.
  const configuredOwnerId = Number(process.env.OWNER_USER_ID);
  if (!Number.isSafeInteger(configuredOwnerId) || configuredOwnerId <= 0) return false;
  return Number(userId) === configuredOwnerId;
}
router.get("/api/owner/copyright-claims", requireAuth, async (req, res) => {
  try {
    if (!(await isOwner(req.session.user.id))) return res.status(403).json({ error: "Owner access only." });
    res.json({ claims: await reels.listCopyrightClaims() });
  } catch (error) { console.error("Copyright claims list error:", error.message); res.status(500).json({ error: "Could not load claims." }); }
});
router.post("/api/owner/copyright-claims/:id/review", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id), action = req.body?.action;
  if (!id) return res.status(400).json({ error: "Invalid claim." });
  if (!["remove", "reject", "restore"].includes(action)) return res.status(400).json({ error: "Choose a valid review action." });
  try {
    if (!(await isOwner(req.session.user.id))) return res.status(403).json({ error: "Owner access only." });
    const done = await reels.reviewCopyrightClaim(id, Number(req.session.user.id), action);
    if (!done) return res.status(404).json({ error: "Claim not found." });
    res.json({ message: "Copyright review action saved." });
  } catch (error) { console.error("Copyright review error:", error.message); res.status(500).json({ error: "Could not save review." }); }
});
router.get("/api/owner/reel-reports", requireAuth, async (req, res) => {
  try {
    if (!(await isOwner(req.session.user.id))) return res.status(403).json({ error: "Owner access only." });
    res.json({ reports: await reels.listOwnerReports() });
  } catch (error) { console.error("Reel reports list error:", error.message); res.status(500).json({ error: "Could not load reports." }); }
});
router.post("/api/owner/reel-reports/:id/review", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id), action = req.body?.action;
  if (!id) return res.status(400).json({ error: "Invalid report." });
  if (!["dismiss", "remove"].includes(action)) return res.status(400).json({ error: "Choose dismiss or remove." });
  try {
    if (!(await isOwner(req.session.user.id))) return res.status(403).json({ error: "Owner access only." });
    const done = await reels.reviewReelReport(id, Number(req.session.user.id), action);
    if (!done) return res.status(404).json({ error: "Report not found." });
    res.json({ message: action === "remove" ? "Reel removed after review." : "Report dismissed." });
  } catch (error) { console.error("Reel report review error:", error.message); res.status(500).json({ error: "Could not save review." }); }
});
router.post("/api/owner/reels/:id/promotional-views", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id), amount = Number(req.body?.amount);
  if (!id) return res.status(400).json({ error: "Invalid Reel." });
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 10000000) return res.status(400).json({ error: "Enter a whole number from 0 to 10,000,000." });
  try {
    if (!(await isOwner(req.session.user.id))) return res.status(403).json({ error: "Owner access only." });
    const reel = await reels.findReel(id);
    if (!reel) return res.status(404).json({ error: "Reel not found." });
    await reels.updatePromotionalViews(id, amount, Number(req.session.user.id));
    res.json({ promotionalViews: amount, message: "Promotional views updated. They remain separate from real views." });
  } catch (error) { console.error("Promotional views error:", error.message); res.status(500).json({ error: "Could not update promotional views." }); }
});

router.get("/api/stories/status", requireAuth, (req, res) => {
  const uploadReady = cloudinaryReady();
  res.json({ uploadReady, maxFileBytes: 10 * 1024 * 1024, message: uploadReady ? "Photo uploads are ready." : "Photo uploads need Cloudinary Cloud Name, API Key and API Secret in Render." });
});
router.get("/api/stories", requireAuth, async (req, res) => {
  try { res.json({ stories: await stories.listActive(Number(req.session.user.id)) }); }
  catch (error) { console.error("Stories list error:", error.message); res.status(500).json({ error: "Could not load stories." }); }
});
router.post("/api/stories/upload", requireAuth, (req, res) => {
  if (!cloudinaryReady()) return res.status(503).json({ error: "Photo uploads are not configured. Check Cloudinary settings in Render." });
  storyUpload.single("image")(req, res, async error => {
    if (error) return res.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "Story image must be 10 MB or smaller." : error.message });
    if (!req.file) return res.status(400).json({ error: "Choose an image first." });
    configureCloudinary();
    try {
      const uploaded = await cloudinary.uploader.upload(req.file.path, { folder: "chatspace/stories", resource_type: "image" });
      if (!uploaded?.secure_url) throw new Error("Cloudinary did not return an image URL.");
      const story = await stories.create(Number(req.session.user.id), uploaded.secure_url,
        typeof req.body.caption === "string" ? req.body.caption.trim().slice(0, 180) : "");
      res.status(201).json({ message: "Your story is live for 24 hours!", id: story.id });
    } catch (err) { uploadError(res, err, "Story"); }
    finally { fs.promises.unlink(req.file.path).catch(() => {}); }
  });
});
router.post("/api/stories/:id/view", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid story." });
  try {
    const viewed = await stories.markViewed(id, Number(req.session.user.id));
    if (!viewed) return res.status(404).json({ error: "This story has expired." });
    res.json({ message: "Story viewed." });
  } catch (error) { console.error("Story view error:", error.message); res.status(500).json({ error: "Could not record story view." }); }
});
router.delete("/api/stories/:id", requireAuth, async (req, res) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid story." });
  try {
    const removed = await stories.remove(id, Number(req.session.user.id));
    if (!removed) return res.status(404).json({ error: "Your story was not found." });
    res.json({ message: "Story deleted." });
  } catch (error) { console.error("Story delete error:", error.message); res.status(500).json({ error: "Could not delete story." }); }
});

module.exports = router;
