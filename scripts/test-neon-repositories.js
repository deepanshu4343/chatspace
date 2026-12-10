"use strict";

require("dotenv").config();
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { pool, query } = require("../postgres");
const users = require("../repositories/users");
const contacts = require("../repositories/contacts");
const messages = require("../repositories/messages");
const publicMessages = require("../repositories/public-messages");
const reels = require("../repositories/reels");
const stories = require("../repositories/stories");

async function main() {
  const suffix = crypto.randomBytes(5).toString("hex");
  let firstId;
  let secondId;
  try {
    const first = await users.createUser({ username: "ci_first_" + suffix, passwordHash: "ci-test-hash" });
    const second = await users.createUser({ username: "ci_second_" + suffix, passwordHash: "ci-test-hash" });
    firstId = Number(first.id);
    secondId = Number(second.id);

    await contacts.addContact(firstId, secondId);
    assert.equal(await contacts.areContacts(firstId, secondId), true);
    assert.equal(await contacts.areContacts(secondId, firstId), true);
    assert.equal((await contacts.listContacts(firstId)).some(row => Number(row.id) === secondId), true);
    await contacts.setChatPin(firstId, secondId, "ci-salt", "ci-hash");
    assert.equal(await contacts.isChatLocked(firstId, secondId), true);
    await contacts.updateContact(firstId, secondId, { locked: false, pinned: true });
    assert.equal(await contacts.isChatLocked(firstId, secondId), false);

    const message = await messages.insertMessage(firstId, secondId, "repository integration test", Date.now());
    assert.equal((await messages.listConversation(firstId, secondId)).length, 1);
    await messages.toggleReaction(message.id, secondId, "👍");
    await messages.markRead(firstId, secondId, message.id, Date.now());
    assert.equal((await messages.serializeMessage(message, firstId)).read, true);
    assert.equal(await messages.togglePinned(message.id, firstId, Date.now()), true);
    assert.equal(await messages.updateMessageText(message.id, firstId, "edited test message", Date.now()) !== null, true);
    assert.equal(await messages.deleteMessage(message.id, firstId, Date.now()) !== null, true);

    const publicMessage = await publicMessages.insert(firstId, first.username, "public test message");
    assert.equal((await publicMessages.listRecent()).some(row => row.id === publicMessage.id), true);

    const reel = await reels.createReel(firstId, "https://example.test/ci.mp4", "CI reel", "Education");
    const feedRows = await reels.listFeed(secondId, "explore");
    const feedReel = feedRows.find(row => Number(row.id) === Number(reel.id));
    assert.ok(feedReel);
    assert.equal((await reels.serializeReel(feedReel, secondId)).creator, first.username);
    await reels.toggleReaction("reel_likes", reel.id, secondId, "reel_dislikes", "like", "Education");
    assert.equal(await reels.recordView(reel.id, secondId, "Education"), 1);
    const comment = await reels.addComment(reel.id, secondId, "CI comment");
    assert.equal((await reels.listComments(reel.id)).some(row => Number(row.id) === Number(comment.id)), true);
    await reels.toggleFollow(secondId, firstId);
    assert.equal((await reels.listFollowing(secondId)).some(row => Number(row.id) === firstId), true);
    assert.equal((await reels.creatorProfile(firstId, secondId)).following, true);
    assert.ok(await reels.setReelSettings(reel.id, firstId, false, true));
    const overview = await reels.creatorOverview(firstId);
    assert.equal(overview.summary.reels, 1);
    assert.equal(typeof overview.videos[0].views, "number");

    const report = await reels.reportReel(reel.id, secondId, "test report");
    assert.ok(report);
    const claim = await reels.createCopyrightClaim(reel.id, secondId, {
      claimantName: "CI Tester", contact: "ci@example.test",
      workDescription: "Test work", details: "Automated disposable database test."
    });
    assert.ok(claim);
    assert.equal((await reels.listOwnerReports()).length > 0, true);
    assert.equal((await reels.listCopyrightClaims()).length > 0, true);
    assert.equal(await reels.reviewCopyrightClaim(claim.id, firstId, "reject"), true);
    assert.equal(await reels.reviewReelReport(report.id, firstId, "dismiss"), true);
    await reels.updatePromotionalViews(reel.id, 10, firstId);
    assert.equal(await reels.softDeleteReel(reel.id, firstId) !== null, true);

    const story = await stories.create(firstId, "https://example.test/ci.jpg", "CI story");
    assert.equal((await stories.listActive(secondId)).some(row => row.id === story.id), true);
    assert.ok(await stories.markViewed(story.id, secondId));
    assert.equal(await stories.remove(story.id, firstId) !== null, true);

    await contacts.removeContact(firstId, secondId);
    assert.equal(await contacts.areContacts(firstId, secondId), false);
    assert.equal(await contacts.areContacts(secondId, firstId), false);
    console.log("Neon repository integration tests passed for users, contacts, messaging, Reels, and Stories.");
  } finally {
    if (firstId && secondId) {
      await query("DELETE FROM users WHERE id = ANY($1::bigint[])", [[firstId, secondId]]).catch(() => {});
    }
    await pool.end();
  }
}

main().catch(error => {
  console.error("Neon repository integration test failed:", error.message);
  process.exitCode = 1;
});
