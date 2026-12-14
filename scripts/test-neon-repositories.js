"use strict";

require("dotenv").config();
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const bcrypt = require("bcryptjs");
const { io: createSocket } = require("socket.io-client");
const { pool, query } = require("../postgres");
const users = require("../repositories/users");
const contacts = require("../repositories/contacts");
const messages = require("../repositories/messages");
const publicMessages = require("../repositories/public-messages");
const reels = require("../repositories/reels");
const stories = require("../repositories/stories");
const videos = require("../repositories/videos");

function withTimeout(promise, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), 10000);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

async function main() {
  const suffix = crypto.randomBytes(5).toString("hex");
  let firstId;
  let secondId;
  const sharedAccountIds = [];
  const sharedPasswords = [];
  let serverProcess;
  let firstSocket;
  let secondSocket;
  try {
    const first = await users.createUser({ username: "ci_first_" + suffix, passwordHash: "ci-test-hash" });
    const second = await users.createUser({ username: "ci_second_" + suffix, passwordHash: "ci-test-hash" });
    firstId = Number(first.id);
    secondId = Number(second.id);

    // Friend-directory lookup must find exact usernames first and must not
    // interpret SQL wildcard characters in a supplied username as patterns.
    const exactSearch = await users.searchUsers(first.username);
    assert.equal(exactSearch.some(user => Number(user.id) === firstId), true);
    const wildcardSearch = await users.searchUsers("%");
    assert.equal(wildcardSearch.some(user => Number(user.id) === firstId), false);

    const testPassword = "ChatSpace-CI-" + suffix + "-safe";
    const passwordHash = await bcrypt.hash(testPassword, 4);
    await users.updateUser(firstId, { password_hash: passwordHash });
    await users.updateUser(secondId, { password_hash: passwordHash });

    // Multiple accounts may share one email and phone; the password must
    // select the intended account during login.
    for (let index = 1; index <= 3; index++) {
      const username = "ci_shared_" + index + "_" + suffix;
      const sharedPassword = "Shared-CI-" + index + "-" + suffix;
      const sharedHash = await bcrypt.hash(sharedPassword, 4);
      const shared = await users.createUser({
        username,
        email: "shared-" + suffix + "@example.test",
        phone: "98765" + String(parseInt(suffix.slice(0, 5), 16) % 100000).padStart(5, "0"),
        passwordHash: sharedHash,
        emailVerified: true
      });
      sharedAccountIds.push(Number(shared.id));
      sharedPasswords.push({ username, password: sharedPassword });
    }

    await contacts.addContact(firstId, secondId);
    assert.equal(await contacts.areContacts(firstId, secondId), true);
    assert.equal(await contacts.areContacts(secondId, firstId), true);
    assert.equal((await contacts.listContacts(firstId)).some(row => Number(row.id) === secondId), true);
    const pinSalt = crypto.randomBytes(16).toString("hex");
    const pinHash = crypto.scryptSync("2468", pinSalt, 64).toString("hex");
    await contacts.setChatPin(firstId, secondId, pinSalt, pinHash);
    assert.equal(await contacts.isChatLocked(firstId, secondId), true);
    for (let attempt = 1; attempt <= 5; attempt++) {
      const failure = await contacts.recordChatPinFailure(firstId, secondId);
      assert.equal(Number(failure.pin_attempt_count), attempt);
    }
    const lockedPin = await contacts.getChatPin(firstId, secondId);
    assert.ok(Number(lockedPin.pin_locked_until) > Date.now(), "Five failed chat PIN attempts must create a persistent 15-minute lockout.");
    await contacts.resetChatPinFailures(firstId, secondId);
    const resetPin = await contacts.getChatPin(firstId, secondId);
    assert.equal(Number(resetPin.pin_attempt_count), 0);
    assert.equal(resetPin.pin_locked_until, null);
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

    const story = await stories.create(firstId, "https://example.test/ci.jpg", "CI story");
    assert.equal((await stories.listActive(secondId)).some(row => row.id === story.id), true);
    assert.ok(await stories.markViewed(story.id, secondId));

    const longVideo = await videos.publish(firstId, { title: "CI long-form video", description: "Long-form video integration test", videoUrl: "https://example.test/ci-long.mp4", thumbnailUrl: null, category: "Education", visibility: "public", durationSeconds: 125 });
    assert.ok(longVideo);
    assert.equal((await videos.listPublic({ search: "CI long-form" })).some(row => Number(row.id) === Number(longVideo.id)), true);
    assert.equal((await videos.findPublic(longVideo.id)).title, "CI long-form video");
    assert.equal(await videos.recordView(longVideo.id, secondId), true);
    assert.equal(await videos.recordView(longVideo.id, secondId), false);
    assert.ok(await videos.addComment(longVideo.id, secondId, "Video CI comment"));
    assert.equal((await videos.listComments(longVideo.id)).some(row => row.text === "Video CI comment"), true);
    assert.equal((await videos.toggleSubscription(secondId, firstId)).subscribed, true);
    assert.equal((await videos.channel(firstId, secondId)).subscribed, true);
    assert.equal((await videos.creatorVideos(firstId, secondId)).some(row => Number(row.id) === Number(longVideo.id)), true);
    assert.equal(await videos.setSettings(longVideo.id, secondId, {title:"Unauthorized",description:"",visibility:"public",commentsEnabled:true}), null, "Other creators must not edit a video.");
    assert.equal(await videos.softDelete(longVideo.id, secondId), null, "Other creators must not delete a video.");
    const privateVideo = await videos.publish(firstId, { title: "CI private video", description: "Must not be public", videoUrl: "https://example.test/private.mp4", thumbnailUrl: null, category: "Other", visibility: "private", durationSeconds: 60 });
    assert.equal(await videos.findPublic(privateVideo.id), null, "Private videos must not be publicly addressable.");
    assert.equal((await videos.creatorVideos(firstId, firstId)).some(row => Number(row.id) === Number(privateVideo.id)), true, "Creators must be able to manage their private uploads.");
    await assert.rejects(() => videos.toggleSubscription(firstId, firstId), /SELF_SUBSCRIBE/);

    const port = crypto.randomInt(32000, 45000);
    const baseUrl = "http://127.0.0.1:" + port;
    serverProcess = spawn(process.execPath, ["server.js"], {
      cwd: require("node:path").join(__dirname, ".."),
      env: {
        ...process.env,
        NODE_ENV: "test",
        SESSION_SECRET: "ci-only-session-secret-" + suffix,
        EMAIL59_KEY: "ci-email59-key",
        OWNER_USER_ID: "0",
        NODE_OPTIONS: `--require="${require("node:path").join(__dirname, "mock-email59.js")}"`,
        PORT: String(port)
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let serverOutput = "";
    serverProcess.stdout.on("data", chunk => { serverOutput += chunk.toString(); });
    serverProcess.stderr.on("data", chunk => { serverOutput += chunk.toString(); });
    let ready = false;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && serverProcess.exitCode === null) {
      try {
        const response = await fetch(baseUrl + "/api/auth/me");
        if (response.status === 401) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!ready) throw new Error("PostgreSQL-backed server did not start: " + serverOutput.slice(-1500));

    // Exercise signup with Email59's managed one-time-code verification API.
    const verificationUsername = "ci_verify_" + suffix;
    const verificationEmail = "verify-" + suffix + "@example.test";
    const verificationPassword = "Verify-CI-" + suffix + "-safe";
    const signupResponse = await fetch(baseUrl + "/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: verificationUsername,
        email: verificationEmail,
        password: verificationPassword
      })
    });
    const signupData = await signupResponse.json();
    assert.equal(signupResponse.status, 201, signupData.error || "Signup with verification code failed.");
    const tooSoonResend = await fetch(baseUrl + "/api/auth/resend-verification-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername })
    });
    assert.equal(tooSoonResend.status, 429, "Immediate resend should be throttled.");
    await query(
      "UPDATE users SET verification_last_sent_at=$1 WHERE username=$2",
      [Date.now() - 31 * 1000, verificationUsername]
    );
    const resendResponse = await fetch(baseUrl + "/api/auth/resend-verification-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername })
    });
    const resendData = await resendResponse.json();
    assert.equal(resendResponse.status, 200, resendData.error || "Verification code resend failed.");
    // The hourly quota counts the initial signup code plus every resend.
    for (let resendNumber = 3; resendNumber <= 5; resendNumber++) {
      await query(
        "UPDATE users SET verification_last_sent_at=$1 WHERE username=$2",
        [Date.now() - 31 * 1000, verificationUsername]
      );
      const allowedResend = await fetch(baseUrl + "/api/auth/resend-verification-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: verificationUsername })
      });
      const allowedData = await allowedResend.json();
      assert.equal(allowedResend.status, 200, allowedData.error || "A resend within the hourly quota was blocked.");
    }
    await query(
      "UPDATE users SET verification_last_sent_at=$1 WHERE username=$2",
      [Date.now() - 31 * 1000, verificationUsername]
    );
    const overLimitResend = await fetch(baseUrl + "/api/auth/resend-verification-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername })
    });
    assert.equal(overLimitResend.status, 429, "The sixth verification email within one hour was not blocked.");

    const wrongCodeResponse = await fetch(baseUrl + "/api/auth/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername, code: "000000" })
    });
    assert.equal(wrongCodeResponse.status, 400, "An incorrect verification code was accepted.");
    for (let attempt = 2; attempt <= 5; attempt++) {
      const failedAttempt = await fetch(baseUrl + "/api/auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: verificationUsername, code: "000000" })
      });
      assert.equal(failedAttempt.status, attempt === 5 ? 429 : 400,
        `Verification attempt ${attempt} returned ${failedAttempt.status}: ${JSON.stringify(await failedAttempt.clone().json())}`);
    }
    const lockedAttempt = await fetch(baseUrl + "/api/auth/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername, code: "123456" })
    });
    assert.equal(lockedAttempt.status, 429, "A correct code bypassed the temporary attempt lockout.");
    // Move beyond the lockout in the disposable test database so success and
    // one-time-code replay behavior can also be verified.
    await query(
      "UPDATE users SET verification_attempt_window_started_at=$1,verification_attempt_count=0,verification_locked_until=NULL WHERE username=$2",
      [Date.now() - 16 * 60 * 1000, verificationUsername]
    );
    const verifyResponse = await fetch(baseUrl + "/api/auth/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername, code: "123456" })
    });
    const verifyData = await verifyResponse.json();
    assert.equal(verifyResponse.status, 200, verifyData.error || "Email verification code was not accepted.");
    const verifiedAttemptState = await query(
      "SELECT verification_attempt_count,verification_locked_until FROM users WHERE username=$1",
      [verificationUsername]
    );
    assert.equal(verifiedAttemptState.rows[0].verification_attempt_count, 0);
    assert.equal(verifiedAttemptState.rows[0].verification_locked_until, null);
    const replayResponse = await fetch(baseUrl + "/api/auth/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername, code: "123456" })
    });
    assert.equal(replayResponse.status, 400, "A verification code was accepted more than once.");
    const resendAfterVerified = await fetch(baseUrl + "/api/auth/resend-verification-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: verificationUsername })
    });
    assert.equal(resendAfterVerified.status, 400, "A verified account was allowed to request another signup code.");
    const verificationUser = await users.findByUsername(verificationUsername);
    assert.ok(verificationUser);
    sharedAccountIds.push(Number(verificationUser.id));

    async function login(username) {
      const response = await fetch(baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: username, password: testPassword })
      });
      const data = await response.json();
      assert.equal(response.status, 200, data.error || "Login failed.");
      const setCookie = response.headers.get("set-cookie");
      assert.ok(setCookie, "Login did not issue a session cookie.");
      return setCookie.split(";")[0];
    }
    const firstCookie = await login(first.username);
    const firstSecondSessionCookie = await login(first.username);
    const secondCookie = await login(second.username);

    // Owner-only moderation endpoints must fail closed when no real owner ID is configured.
    const unconfiguredOwnerResponse = await fetch(baseUrl + "/api/owner/reel-reports", {
      headers: { Cookie: firstCookie }
    });
    assert.equal(unconfiguredOwnerResponse.status, 403, "An ordinary account gained owner access without OWNER_USER_ID.");

    for (const [index, identifier] of [
      [1, "shared-" + suffix + "@example.test"],
      [2, "98765" + String(parseInt(suffix.slice(0, 5), 16) % 100000).padStart(5, "0")]
    ]) {
      const account = sharedPasswords[index];
      const response = await fetch(baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier, password: account.password })
      });
      const loginData = await response.json();
      assert.equal(response.status, 200, loginData.error || "Shared identifier login failed.");
      const cookie = response.headers.get("set-cookie").split(";")[0];
      const meResponse = await fetch(baseUrl + "/api/auth/me", { headers: { Cookie: cookie } });
      assert.equal((await meResponse.json()).user.username, account.username);
    }

    const firstMe = await fetch(baseUrl + "/api/auth/me", { headers: { Cookie: firstCookie } });
    const secondMe = await fetch(baseUrl + "/api/auth/me", { headers: { Cookie: secondCookie } });
    assert.equal((await firstMe.json()).user.username, first.username);
    assert.equal((await secondMe.json()).user.username, second.username);

    const firstContactsResponse = await fetch(baseUrl + "/api/chat/contacts", { headers: { Cookie: firstCookie } });
    const secondContactsResponse = await fetch(baseUrl + "/api/chat/contacts", { headers: { Cookie: secondCookie } });
    assert.equal((await firstContactsResponse.json()).contacts.some(row => Number(row.id) === secondId), true);
    assert.equal((await secondContactsResponse.json()).contacts.some(row => Number(row.id) === firstId), true);
    const directoryResponse = await fetch(baseUrl + "/api/auth/users?q=" + encodeURIComponent(second.username), { headers: { Cookie: firstCookie } });
    assert.equal((await directoryResponse.json()).users.some(row => Number(row.id) === secondId), true);

    const caseInsensitiveDirectory = await fetch(baseUrl + "/api/auth/users?q=" + encodeURIComponent(second.username.toUpperCase()), { headers: { Cookie: firstCookie } });
    assert.equal(caseInsensitiveDirectory.status, 200);
    assert.equal((await caseInsensitiveDirectory.json()).users.some(row => Number(row.id) === secondId), true,
      "Friend directory search must be case-insensitive.");
    const selfDirectoryAdd = await fetch(baseUrl + "/api/chat/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ username: first.username })
    });
    assert.equal(selfDirectoryAdd.status, 404, "A user must not be able to add themselves as a friend.");
    const duplicateDirectoryAdd = await fetch(baseUrl + "/api/chat/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ username: second.username.toUpperCase() })
    });
    assert.equal(duplicateDirectoryAdd.status, 200, "Adding an existing friend again should be safe and idempotent.");
    assert.equal((await contacts.listContacts(firstId)).filter(row => Number(row.id) === secondId).length, 1,
      "Repeated friend requests must not create duplicate contact rows.");

    // Exercise the real HTTP PIN endpoints, not only the repository counters.
    const lockPinResponse = await fetch(baseUrl + "/api/chat/lock-pin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ contactId: secondId, pin: "2468" })
    });
    assert.equal(lockPinResponse.status, 200, "Could not configure a chat PIN through the HTTP API.");
    for (let attempt = 1; attempt <= 4; attempt++) {
      const wrongPinResponse = await fetch(baseUrl + "/api/chat/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: firstCookie },
        body: JSON.stringify({ contactId: secondId, pin: "1357" })
      });
      assert.equal(wrongPinResponse.status, 401, "Incorrect PIN should be rejected before the lockout threshold.");
      assert.equal((await wrongPinResponse.json()).attemptsRemaining, 5 - attempt);
    }
    const fifthWrongPinResponse = await fetch(baseUrl + "/api/chat/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ contactId: secondId, pin: "1357" })
    });
    assert.equal(fifthWrongPinResponse.status, 429, "The fifth incorrect PIN must activate the HTTP lockout.");
    const lockedHttpResponse = await fetch(baseUrl + "/api/chat/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ contactId: secondId, pin: "2468" })
    });
    assert.equal(lockedHttpResponse.status, 429, "HTTP unlock must reject even the correct PIN during lockout.");
    await contacts.resetChatPinFailures(firstId, secondId);
    const correctHttpResponse = await fetch(baseUrl + "/api/chat/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ contactId: secondId, pin: "2468" })
    });
    assert.equal(correctHttpResponse.status, 200, "Correct PIN should unlock after the failed-attempt counter is reset.");
    assert.equal((await correctHttpResponse.json()).unlocked, true);

    function connectSocket(cookie) {
      return new Promise((resolve, reject) => {
        const socket = createSocket(baseUrl, {
          transports: ["websocket"],
          reconnection: false,
          extraHeaders: { Cookie: cookie }
        });
        socket.once("connect", () => resolve(socket));
        socket.once("connect_error", reject);
      });
    }
    firstSocket = await connectSocket(firstCookie);
    secondSocket = await connectSocket(secondCookie);

    // Socket.IO uses the same persistent lockout and PIN verifier as HTTP.
    for (let attempt = 1; attempt <= 4; attempt++) {
      const errorEvent = new Promise(resolve => firstSocket.once("private message error", resolve));
      firstSocket.emit("unlock private chat", { username: second.username, pin: "1357" });
      const result = await withTimeout(errorEvent, "Socket.IO PIN failure response timed out.");
      assert.match(result.error, /Incorrect chat PIN/);
    }
    const socketLockedEvent = new Promise(resolve => firstSocket.once("private message error", resolve));
    firstSocket.emit("unlock private chat", { username: second.username, pin: "1357" });
    const socketLockedResult = await withTimeout(socketLockedEvent, "Socket.IO lockout response timed out.");
    assert.match(socketLockedResult.error, /15 minutes/);
    const socketCorrectDuringLockout = new Promise(resolve => firstSocket.once("private message error", resolve));
    firstSocket.emit("unlock private chat", { username: second.username, pin: "2468" });
    const socketCorrectLockedResult = await withTimeout(socketCorrectDuringLockout, "Socket.IO correct-PIN lockout response timed out.");
    assert.match(socketCorrectLockedResult.error, /15 minutes/);
    await contacts.resetChatPinFailures(firstId, secondId);
    const socketUnlockedEvent = new Promise(resolve => firstSocket.once("private chat unlocked", resolve));
    firstSocket.emit("unlock private chat", { username: second.username, pin: "2468" });
    const socketUnlocked = await withTimeout(socketUnlockedEvent, "Socket.IO correct PIN unlock timed out.");
    assert.equal(socketUnlocked.username, second.username);
    let senderGotRecipientEvent = false;
    firstSocket.on("private message", () => { senderGotRecipientEvent = true; });
    const recipientEvent = new Promise(resolve => secondSocket.once("private message", resolve));
    const senderAck = new Promise(resolve => firstSocket.once("private message sent", resolve));
    firstSocket.emit("private message", {
      to: second.username,
      text: "CI socket delivery test",
      clientId: "ci-private-message-1"
    });
    const [receivedMessage, sentAck] = await withTimeout(Promise.all([recipientEvent, senderAck]), "Socket.IO private message delivery timed out.");
    assert.equal(receivedMessage.text, "CI socket delivery test");
    assert.equal(receivedMessage.mine, false);
    assert.equal(sentAck.text, "CI socket delivery test");
    assert.equal(sentAck.mine, true);
    assert.equal(sentAck.to, second.username);
    assert.equal(sentAck.clientId, "ci-private-message-1");
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(senderGotRecipientEvent, false, "Sender must not receive a duplicate recipient event.");

    const historyPromise = new Promise(resolve => secondSocket.once("private history", resolve));
    secondSocket.emit("get private history", { username: first.username });
    const socketHistory = await withTimeout(historyPromise, "Socket.IO private history timed out.");
    assert.equal(socketHistory.messages.some(row => row.text === "CI socket delivery test"), true);

    const reelsResponse = await fetch(baseUrl + "/api/reels?feed=explore", { headers: { Cookie: secondCookie } });
    const reelsData = await reelsResponse.json();
    assert.equal(reelsResponse.status, 200);
    assert.equal(reelsData.reels.some(row => Number(row.id) === Number(reel.id)), true);
    const ciReel = reelsData.reels.find(row => Number(row.id) === Number(reel.id));
    assert.equal(ciReel.isOwner, false, "A public username must never make an ordinary creator appear as the owner.");
    const commentsResponse = await fetch(baseUrl + "/api/reels/" + reel.id + "/comments", { headers: { Cookie: secondCookie } });
    assert.equal((await commentsResponse.json()).disabled, true);
    const videosResponse = await fetch(baseUrl + "/api/videos?q=CI+long-form", { headers: { Cookie: secondCookie } });
    const videosData = await videosResponse.json();
    assert.equal(videosResponse.status, 200);
    assert.equal(videosData.videos.some(row => Number(row.id) === Number(longVideo.id)), true);
    const videoDetailResponse = await fetch(baseUrl + "/api/videos/" + longVideo.id, { headers: { Cookie: secondCookie } });
    assert.equal(videoDetailResponse.status, 200);
    const videoCommentResponse = await fetch(baseUrl + "/api/videos/" + longVideo.id + "/comments", { headers: { Cookie: secondCookie } });
    assert.equal((await videoCommentResponse.json()).comments.length, 1);
    const storiesResponse = await fetch(baseUrl + "/api/stories", { headers: { Cookie: secondCookie } });
    const storiesData = await storiesResponse.json();
    assert.equal(storiesResponse.status, 200);
    assert.equal(storiesData.stories.some(row => row.id === story.id), true);

    assert.equal(await reels.softDeleteReel(reel.id, firstId) !== null, true);
    assert.equal(await stories.remove(story.id, firstId) !== null, true);

    // A second active session must continue to authenticate by stable user ID
    // after the account changes its username in the first session.
    const renameResponse = await fetch(baseUrl + "/api/auth/change-username", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: firstCookie },
      body: JSON.stringify({ username: "renamed_" + suffix })
    });
    assert.equal(renameResponse.status, 200, "Username change failed.");
    const secondSessionSettings = await fetch(baseUrl + "/api/auth/settings", {
      headers: { Cookie: firstSecondSessionCookie }
    });
    assert.equal(secondSessionSettings.status, 200, "An older session stopped working after username change.");
    assert.equal((await secondSessionSettings.json()).user.username, "renamed_" + suffix);
    const secondSessionMeAfterRename = await fetch(baseUrl + "/api/auth/me", {
      headers: { Cookie: firstSecondSessionCookie }
    });
    assert.equal(secondSessionMeAfterRename.status, 200);
    assert.equal((await secondSessionMeAfterRename.json()).user.username, "renamed_" + suffix);
    // Socket.IO must also accept a still-valid session cookie whose stored
    // username is stale, because the session contains the stable account ID.
    const renamedSessionSocket = await connectSocket(firstSecondSessionCookie);
    renamedSessionSocket.disconnect();

    await contacts.removeContact(firstId, secondId);
    assert.equal(await contacts.areContacts(firstId, secondId), false);
    assert.equal(await contacts.areContacts(secondId, firstId), false);
    console.log("Neon integration tests passed for two-account sessions, friends, Socket.IO messaging, Reels, and Stories.");
  } finally {
    firstSocket?.disconnect();
    secondSocket?.disconnect();
    if (serverProcess && serverProcess.exitCode === null) {
      serverProcess.kill("SIGTERM");
      await new Promise(resolve => {
        const timeout = setTimeout(resolve, 3000);
        serverProcess.once("exit", () => { clearTimeout(timeout); resolve(); });
      });
    }
    const cleanupIds = [firstId, secondId, ...sharedAccountIds].filter(Boolean);
    if (cleanupIds.length) {
      // Remove moderation/audit references before deleting disposable CI users.
      await query("DELETE FROM reel_reports WHERE reviewed_by = ANY($1::bigint[])", [cleanupIds]).catch(() => {});
      await query("DELETE FROM copyright_claims WHERE reviewed_by = ANY($1::bigint[])", [cleanupIds]).catch(() => {});
      await query("DELETE FROM reel_promotions WHERE updated_by = ANY($1::bigint[])", [cleanupIds]).catch(() => {});
      await query("DELETE FROM users WHERE id = ANY($1::bigint[])", [cleanupIds]).catch(() => {});
    }
    await pool.end();
  }
}

main().catch(error => {
  console.error("Neon repository integration test failed:", error.message);
  process.exitCode = 1;
});
