"use strict";

require("dotenv").config();

const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const session = require("express-session");
const { OAuth2Client } = require("google-auth-library");
const { query, queryOne, queryMany, transaction } = require("./postgres");
const users = require("./repositories/users");

const router = express.Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const makeToken = () => crypto.randomBytes(32).toString("hex");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

function isUsernameConflict(error) {
  return error?.code === "23505" &&
    ["users_username_lower_unique", "users_username_key"].includes(error.constraint);
}

function normalizePhone(value) {
  let phone = String(value || "").replace(/[\s\-()]/g, "");
  if (phone.startsWith("+91")) phone = phone.slice(3);
  else if (phone.startsWith("91") && phone.length === 12) phone = phone.slice(2);
  return /^\d{10}$/.test(phone) ? phone : "";
}

function baseUrl() {
  return (process.env.BASE_URL || "https://chatspace-5rs3.onrender.com").replace(/\/$/, "");
}

function validEmail(email) {
  return typeof email === "string" && email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function sendEmail(to, subject, text) {
  if (!process.env.EMAIL59_KEY) throw new Error("EMAIL59_KEY is missing");
  const response = await fetch("https://email59.com/v1/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.EMAIL59_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ from: "chatspace", to, subject, text })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(result));
  return result;
}

async function startEmailVerification(to) {
  if (!process.env.EMAIL59_KEY) throw new Error("EMAIL59_KEY is missing");
  const response = await fetch("https://email59.com/v1/verify/start", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.EMAIL59_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ to, app_name: "ChatSpace", expires_in: 600 })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) throw new Error(JSON.stringify(result));
  return result;
}

async function checkEmailVerification(id, code) {
  if (!process.env.EMAIL59_KEY) throw new Error("EMAIL59_KEY is missing");
  const response = await fetch("https://email59.com/v1/verify/check", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.EMAIL59_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ id, code })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(JSON.stringify(result));
  return result.valid === true;
}

function createLoginSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) return reject(error);
      req.session.user = { id: Number(user.id), username: user.username };
      req.session.save((saveError) => saveError ? reject(saveError) : resolve());
    });
  });
}

const PgSession = require("connect-pg-simple")(session);
const sessionStore = new PgSession({
  conString: process.env.DATABASE_URL,
  tableName: "chat_sessions",
  createTableIfMissing: false,
  pruneSessionInterval: 15
});

const sessionMiddleware = session({
  name: "chat.sid",
  secret: process.env.SESSION_SECRET,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});

async function requireAuth(req, res, next) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id && !sessionUser?.username) {
      return res.status(401).json({ error: "Please log in first." });
    }
    // Session IDs remain stable when a user changes their username. Fall back
    // to username only for older sessions created before IDs were stored.
    const user = sessionUser.id
      ? await users.findById(sessionUser.id)
      : await users.findByUsername(sessionUser.username);
    if (!user) return res.status(401).json({ error: "Please log in first." });
    req.session.user = { id: Number(user.id), username: user.username };
    next();
  } catch (error) {
    console.error("PostgreSQL auth middleware:", error.message);
    res.status(503).json({ error: "Account service temporarily unavailable." });
  }
}

router.get("/users", requireAuth, async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 40) : "";
    const found = await users.searchUsers(q);
    res.json({ users: found.filter((u) => Number(u.id) !== Number(req.session.user.id)) });
  } catch (error) {
    console.error("Friend directory error:", error.message);
    res.status(500).json({ error: "Could not search users." });
  }
});

router.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.session.user });
});

router.post("/google", async (req, res) => {
  try {
    if (!process.env.GOOGLE_CLIENT_ID) return res.status(500).json({ error: "Google Sign-In is not configured." });
    const credential = typeof req.body.credential === "string" ? req.body.credential : "";
    if (!credential) return res.status(400).json({ error: "Google credential missing." });
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      return res.status(401).json({ error: "Google account could not be verified." });
    }
    const email = payload.email.trim().toLowerCase();
    let user = await queryOne("SELECT * FROM users WHERE google_id = $1", [payload.sub]);
    if (!user) {
      // Serialize Google auto-linking with signups and email changes. Recheck
      // both the Google ID and shared-email account count while holding the
      // same email advisory lock used by those write paths.
      const linked = await transaction(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`email:${email}`]);
        const byGoogleId = await client.query("SELECT * FROM users WHERE google_id=$1 LIMIT 1", [payload.sub]);
        if (byGoogleId.rowCount) return byGoogleId.rows[0];
        const emailAccounts = await client.query(
          "SELECT * FROM users WHERE LOWER(email)=LOWER($1) ORDER BY id",
          [email]
        );
        if (emailAccounts.rowCount > 1) {
          const error = new Error("GOOGLE_EMAIL_AMBIGUOUS");
          error.code = "GOOGLE_EMAIL_AMBIGUOUS";
          throw error;
        }
        if (emailAccounts.rowCount === 1) {
          const account = emailAccounts.rows[0];
          if (account.google_id && account.google_id !== payload.sub) {
            const error = new Error("GOOGLE_EMAIL_LINKED");
            error.code = "GOOGLE_EMAIL_LINKED";
            throw error;
          }
          const updated = await client.query(
            "UPDATE users SET google_id=$1,email_verified=TRUE WHERE id=$2 RETURNING *",
            [payload.sub, account.id]
          );
          return updated.rows[0];
        }
        return null;
      });
      if (linked) {
        user = linked;
      } else {
        let username = "";
        for (let i = 0; i < 30; i++) {
          const base = email.split("@")[0].replace(/[^a-zA-Z0-9_]/g, "").slice(0, 14) || "user";
          const candidate = `${base}_${crypto.randomInt(1000, 99999)}`.slice(0, 20);
          if (!(await users.findByUsername(candidate))) { username = candidate; break; }
        }
        if (!username) throw new Error("Could not generate unique username");
        const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);
        user = await transaction(async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`username:${username.toLowerCase()}`]);
          await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`email:${email}`]);
          const usernameExists = await client.query(
            "SELECT 1 FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1",
            [username]
          );
          if (usernameExists.rowCount) {
            const error = new Error("USERNAME_TAKEN");
            error.code = "USERNAME_TAKEN";
            throw error;
          }
          const count = await client.query(
            "SELECT COUNT(*)::int AS count FROM users WHERE LOWER(email)=LOWER($1)",
            [email]
          );
          if (count.rows[0].count >= 3) throw new Error("EMAIL_ACCOUNT_LIMIT");
          const inserted = await client.query(
            `INSERT INTO users(username,email,password_hash,email_verified,google_id)
             VALUES($1,$2,$3,TRUE,$4) RETURNING *`,
            [username,email,passwordHash,payload.sub]
          );
          return inserted.rows[0];
        });
      }
    }
    await createLoginSession(req, user);
    res.json({ message: "Google Sign-In successful.", user: { id: Number(user.id), username: user.username } });
  } catch (error) {
    if (error.code === "GOOGLE_EMAIL_AMBIGUOUS") return res.status(409).json({
      error: "This email belongs to multiple ChatSpace accounts. Sign in with your unique username and password."
    });
    if (error.code === "GOOGLE_EMAIL_LINKED") return res.status(409).json({ error: "This email is linked to another Google account." });
    if (error.message === "EMAIL_ACCOUNT_LIMIT") return res.status(409).json({ error: "This email already has 3 ChatSpace accounts." });
    if (error.message === "USERNAME_TAKEN" || isUsernameConflict(error)) return res.status(409).json({ error: "Could not reserve a unique username for this Google account. Please try again." });
    console.error("Google Sign-In error:", error.message);
    res.status(401).json({ error: "Google Sign-In failed. Please try again." });
  }
});

router.post("/signup", async (req, res) => {
  try {
    const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phone = normalizePhone(req.body.phone);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: "Username 3-20 characters ka hona chahiye." });
    if (!validEmail(email)) return res.status(400).json({ error: "Valid email address enter karo." });
    if (req.body.phone && !phone) return res.status(400).json({ error: "Valid 10-digit Indian mobile number enter karo." });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Password 8 se 72 characters ka hona chahiye." });
    const passwordHash = await bcrypt.hash(password, 12);
    const created = await transaction(async (client) => {
      // Serialize signups sharing an email or phone so simultaneous requests
      // cannot exceed the three-account limit.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`username:${username.toLowerCase()}`]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`email:${email}`]);
      if (phone) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`phone:${phone}`]);
      const usernameExists = await client.query(
        "SELECT 1 FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1",
        [username]
      );
      if (usernameExists.rowCount) {
        const error = new Error("USERNAME_TAKEN");
        error.code = "USERNAME_TAKEN";
        throw error;
      }
      const emailCount = await client.query(
        "SELECT COUNT(*)::int AS count FROM users WHERE LOWER(email)=LOWER($1)",
        [email]
      );
      if (emailCount.rows[0].count >= 3) {
        const error = new Error("EMAIL_LIMIT");
        error.code = "EMAIL_LIMIT";
        throw error;
      }
      if (phone) {
        const phoneCount = await client.query(
          "SELECT COUNT(*)::int AS count FROM users WHERE phone=$1",
          [phone]
        );
        if (phoneCount.rows[0].count >= 3) {
          const error = new Error("PHONE_LIMIT");
          error.code = "PHONE_LIMIT";
          throw error;
        }
      }
      const inserted = await client.query(
        `INSERT INTO users (
          username,email,phone,password_hash,email_verified,
          verification_hash,verification_expires,verification_id
        ) VALUES ($1,$2,$3,$4,FALSE,NULL,NULL,NULL)
        RETURNING id,username`,
        [username,email,phone || null,passwordHash]
      );
      return inserted.rows[0];
    });
    try {
      const verification = await startEmailVerification(email);
      const sentAt = Date.now();
      await query(
        "UPDATE users SET verification_id=$1,verification_expires=$2,verification_last_sent_at=$3,verification_window_started_at=$3,verification_send_count=1 WHERE id=$4 AND email_verified=FALSE",
        [verification.id, sentAt + Number(verification.expires_in_seconds || 600) * 1000, sentAt, created.id]
      );
    } catch (mailError) {
      await users.deleteUnverifiedUserById(created.id);
      console.error("Verification code error:", mailError.message);
      return res.status(500).json({ error: "Verification code nahi bhej paaye. Email address check karo." });
    }
    res.status(201).json({ message: "Account bana diya! Email mein 6-digit verification code check karo.", verificationRequired: true });
  } catch (error) {
    if (error.code === "USERNAME_TAKEN" || isUsernameConflict(error)) return res.status(409).json({ error: "This username is already taken." });
    if (error.code === "EMAIL_LIMIT") return res.status(409).json({ error: "This email already has 3 ChatSpace accounts." });
    if (error.code === "PHONE_LIMIT") return res.status(409).json({ error: "This phone number already has 3 ChatSpace accounts." });
    console.error("Signup error:", error.message);
    res.status(500).json({ error: "Signup fail hua. Dobara try karo." });
  }
});

router.post("/resend-verification-code", async (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: "Enter your ChatSpace username." });
  }
  try {
    const result = await transaction(async (client) => {
      const found = await client.query(
        "SELECT id,email,verification_id,verification_last_sent_at,verification_window_started_at,verification_send_count FROM users WHERE LOWER(username)=LOWER($1) AND email_verified=FALSE FOR UPDATE",
        [username]
      );
      const user = found.rows[0];
      if (!user || !user.email) return { kind: "unavailable" };
      const now = Date.now();
      const lastSent = Number(user.verification_last_sent_at || 0);
      const windowStarted = Number(user.verification_window_started_at || 0);
      let count = Number(user.verification_send_count || 0);
      let windowStart = windowStarted;
      if (!windowStart || now - windowStart >= 60 * 60 * 1000) {
        count = 0;
        windowStart = now;
      }
      if (lastSent && now - lastSent < 30 * 1000) {
        return { kind: "cooldown", retryAfter: Math.ceil((30 * 1000 - (now - lastSent)) / 1000) };
      }
      if (count >= 5) {
        return { kind: "limit", retryAfter: Math.ceil((60 * 60 * 1000 - (now - windowStart)) / 1000) };
      }
      const verification = await startEmailVerification(user.email);
      await client.query(
        "UPDATE users SET verification_id=$1,verification_expires=$2,verification_last_sent_at=$3,verification_window_started_at=$4,verification_send_count=$5 WHERE id=$6 AND email_verified=FALSE",
        [verification.id, now + Number(verification.expires_in_seconds || 600) * 1000, now, windowStart, count + 1, user.id]
      );
      return { kind: "sent" };
    });
    if (result.kind === "unavailable") {
      return res.status(400).json({ error: "No pending email verification was found for that username." });
    }
    if (result.kind === "cooldown") {
      res.set("Retry-After", String(result.retryAfter));
      return res.status(429).json({ error: "Please wait before requesting another code.", retryAfter: result.retryAfter });
    }
    if (result.kind === "limit") {
      res.set("Retry-After", String(result.retryAfter));
      return res.status(429).json({ error: "You have reached the five-code hourly limit. Try again later.", retryAfter: result.retryAfter });
    }
    return res.json({ message: "A new verification code has been sent. The previous code will no longer work." });
  } catch (error) {
    console.error("Resend verification code error:", error.message);
    return res.status(503).json({ error: "Could not send a new code right now. Please try again later." });
  }
});

router.post("/verify-code", async (req, res) => {
  try {
    const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const code = typeof req.body.code === "string" ? req.body.code.trim() : "";
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter your username and the 6-digit code." });
    }

    // Serialize attempts per pending account. Six-digit codes need a persistent
    // attempt limit so repeated guesses cannot be made at unlimited speed.
    const result = await transaction(async (client) => {
      const found = await client.query(
        `SELECT id,verification_id,verification_attempt_window_started_at,
                verification_attempt_count,verification_locked_until
           FROM users
          WHERE LOWER(username)=LOWER($1)
            AND email_verified=FALSE
            AND verification_id IS NOT NULL
            AND verification_expires>$2
          FOR UPDATE`,
        [username, Date.now()]
      );
      const user = found.rows[0];
      if (!user) return { kind: "unavailable" };

      const now = Date.now();
      const lockedUntil = Number(user.verification_locked_until || 0);
      if (lockedUntil > now) {
        return { kind: "locked", retryAfter: Math.ceil((lockedUntil - now) / 1000) };
      }

      let windowStarted = Number(user.verification_attempt_window_started_at || 0);
      let attempts = Number(user.verification_attempt_count || 0);
      if (!windowStarted || now - windowStarted >= 15 * 60 * 1000) {
        windowStarted = now;
        attempts = 0;
      }

      const valid = await checkEmailVerification(user.verification_id, code);
      if (!valid) {
        attempts += 1;
        const nextLock = attempts >= 5 ? now + 15 * 60 * 1000 : null;
        await client.query(
          `UPDATE users
              SET verification_attempt_window_started_at=$1,
                  verification_attempt_count=$2,
                  verification_locked_until=$3
            WHERE id=$4 AND email_verified=FALSE`,
          [windowStarted, attempts, nextLock, user.id]
        );
        return { kind: "invalid", locked: Boolean(nextLock) };
      }

      const updated = await client.query(
        `UPDATE users
            SET email_verified=TRUE,
                verification_id=NULL,
                verification_hash=NULL,
                verification_expires=NULL,
                verification_attempt_window_started_at=NULL,
                verification_attempt_count=0,
                verification_locked_until=NULL
          WHERE id=$1 AND verification_id=$2 AND email_verified=FALSE
          RETURNING id`,
        [user.id, user.verification_id]
      );
      return updated.rowCount ? { kind: "verified" } : { kind: "already-verified" };
    });

    if (result.kind === "unavailable") {
      return res.status(400).json({ error: "Verification code invalid or expired. Request a new code if needed." });
    }
    if (result.kind === "locked") {
      res.set("Retry-After", String(result.retryAfter));
      return res.status(429).json({ error: "Too many incorrect codes. Try again after the temporary lock expires.", retryAfter: result.retryAfter });
    }
    if (result.kind === "invalid") {
      return res.status(result.locked ? 429 : 400).json({
        error: result.locked
          ? "Too many incorrect codes. Verification is temporarily locked for 15 minutes."
          : "That verification code is incorrect, expired, or already used."
      });
    }
    if (result.kind === "already-verified") {
      return res.status(409).json({ error: "This account has already been verified." });
    }
    return res.json({ message: "Email verified! Ab login kar sakte ho." });
  } catch (error) {
    console.error("Verification code check error:", error.message);
    return res.status(503).json({ error: "Could not verify the code right now. Please try again." });
  }
});

router.get("/verify", async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  if (!token) return res.status(400).json({ error: "Verification token missing hai." });
  const user = await queryOne("SELECT id FROM users WHERE verification_hash=$1 AND verification_expires>$2", [hashToken(token), Date.now()]);
  if (!user) return res.status(400).json({ error: "Verification link invalid ya expire ho gaya." });
  await query("UPDATE users SET email_verified=TRUE, verification_hash=NULL, verification_expires=NULL WHERE id=$1", [user.id]);
  res.json({ message: "Email verified! Ab login kar sakte ho." });
});

router.post("/login", async (req, res) => {
  try {
    const identifier = typeof req.body.identifier === "string" ? req.body.identifier.trim() :
      typeof req.body.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!identifier || !password) return res.status(400).json({ error: "Username, email ya mobile number aur password enter karo." });
    const phone = normalizePhone(identifier);
    const matches = await queryMany(
      `SELECT * FROM users
        WHERE LOWER(username)=LOWER($1)
           OR LOWER(email)=LOWER($2)
           OR phone=$3
        ORDER BY id
        LIMIT 7`,
      [identifier, identifier.toLowerCase(), phone || null]
    );
    // Email and phone can identify up to three accounts; the password selects
    // the matching account. Usernames remain unique and are the clearest login.
    let user = null;
    for (const candidate of matches) {
      if (await bcrypt.compare(password, candidate.password_hash)) {
        user = candidate;
        break;
      }
    }
    if (!user) return res.status(401).json({ error: "Login details ya password galat hain." });
    await createLoginSession(req, user);
    res.json({ user: { id: Number(user.id), username: user.username } });
  } catch (error) {
    console.error("Login error:", error.message);
    res.status(500).json({ error: "Login fail hua. Dobara try karo." });
  }
});

router.post("/forgot-password", async (req, res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  try {
    const accounts = await queryMany("SELECT id, username, email FROM users WHERE LOWER(email)=LOWER($1) AND email_verified=TRUE ORDER BY id", [email]);
    // Avoid resetting an arbitrary account when one email belongs to several users.
    const user = accounts.length === 1 ? accounts[0] : null;
    if (user) {
      const token = makeToken();
      await query("UPDATE users SET reset_hash=$1, reset_expires=$2 WHERE id=$3", [hashToken(token), Date.now()+15*60*1000, user.id]);
      const link = `${baseUrl()}/?reset=${token}`;
      try {
        await sendEmail(user.email, "Reset your ChatSpace password",
          `Hi ${user.username},

Reset your password using this link (valid for 15 minutes):

${link}

If you did not request this, ignore this email.`);
      } catch (mailError) { console.error("Password reset email error:", mailError.message); }
    }
    res.json({ message: "Agar is email par verified account hai, reset link bhej diya jayega." });
  } catch (error) {
    console.error("Forgot password error:", error.message);
    res.status(500).json({ error: "Request process nahi ho saki." });
  }
});

router.post("/reset-password", async (req, res) => {
  try {
    const token = typeof req.body.token === "string" ? req.body.token : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Naya password 8 se 72 characters ka hona chahiye." });
    const user = await queryOne("SELECT id FROM users WHERE reset_hash=$1 AND reset_expires>$2", [hashToken(token), Date.now()]);
    if (!user) return res.status(400).json({ error: "Reset link invalid ya expire ho gaya." });
    const passwordHash = await bcrypt.hash(password, 12);
    await query("UPDATE users SET password_hash=$1, reset_hash=NULL, reset_expires=NULL WHERE id=$2", [passwordHash, user.id]);
    res.json({ message: "Password reset ho gaya! Ab naye password se login karo." });
  } catch (error) {
    console.error("Reset password error:", error.message);
    res.status(500).json({ error: "Password reset nahi ho paaya." });
  }
});

router.post("/logout", (req, res) => {
  if (!req.session) {
    res.clearCookie("chat.sid", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    });
    return res.redirect(303, "/");
  }

  req.session.destroy((error) => {
    if (error) {
      console.error("Logout session destroy error:", error.message);
      return res.status(500).send("Could not log out. Please try again.");
    }

    res.clearCookie("chat.sid", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    });
    return res.redirect(303, "/");
  });
});

router.get("/settings", requireAuth, async (req, res) => {
  const user = await queryOne(
    "SELECT id, username, email, email_verified, phone, recovery_email, recovery_email_verified, created_at FROM users WHERE id=$1",
    [req.session.user.id]
  );
  if (!user) return res.status(404).json({ error: "Account not found." });
  res.json({ user });
});

router.post("/change-username", requireAuth, async (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: "Username must be 3-20 characters and use only letters, numbers or underscores." });
  try {
    const updated = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`username:${username.toLowerCase()}`]);
      const existing = await client.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1) AND id<>$2 LIMIT 1", [username, req.session.user.id]);
      if (existing.rowCount) return false;
      const result = await client.query("UPDATE users SET username=$1 WHERE id=$2 RETURNING id", [username, req.session.user.id]);
      return result.rowCount === 1;
    });
    if (!updated) return res.status(409).json({ error: "That username is already taken." });
    req.session.user.username = username;
    req.session.save((error) => {
      if (error) return res.status(500).json({ error: "Could not update session." });
      res.json({ message: "Username updated successfully.", username });
    });
  } catch (error) {
    if (isUsernameConflict(error)) return res.status(409).json({ error: "That username is already taken." });
    console.error("Change username error:", error.message);
    res.status(500).json({ error: "Could not update username." });
  }
});

router.post("/change-email", requireAuth, async (req, res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  const userId = req.session.user.id;
  const user = await queryOne("SELECT email FROM users WHERE id=$1", [userId]);
  if (!user) return res.status(404).json({ error: "Account not found." });
  if (email === user.email) return res.status(400).json({ error: "This is already your current email." });
  const recoveryConflict = await queryOne("SELECT id FROM users WHERE LOWER(recovery_email)=LOWER($1) AND id<>$2", [email,userId]);
  if (recoveryConflict) return res.status(409).json({ error: "This email is already used as another account's recovery email." });
  const emailCount = await queryOne("SELECT COUNT(*)::int AS count FROM users WHERE LOWER(email)=LOWER($1) AND id<>$2", [email,userId]);
  if (emailCount.count >= 3) return res.status(409).json({ error: "This email already has 3 ChatSpace accounts." });
  const token = makeToken();
  await query("UPDATE users SET pending_email=$1,pending_email_hash=$2,pending_email_expires=$3 WHERE id=$4", [email,hashToken(token),Date.now()+30*60*1000,userId]);
  try {
    const link = `${baseUrl()}/api/auth/verify-change-email?token=${encodeURIComponent(token)}`;
    await sendEmail(email,"Verify your new ChatSpace email",`You requested to change your ChatSpace email.

Verify the new address using this link (valid for 30 minutes):

${link}

If you did not request this change, ignore this email.`);
    res.json({ message: "Verification link sent to your new email address." });
  } catch (error) {
    await query("UPDATE users SET pending_email=NULL,pending_email_hash=NULL,pending_email_expires=NULL WHERE id=$1",[userId]);
    console.error("Change email error:",error.message);
    res.status(500).json({ error: "Could not send the verification email." });
  }
});

router.get("/verify-change-email", async (req,res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const user = await queryOne("SELECT id,pending_email FROM users WHERE pending_email_hash=$1 AND pending_email_expires>$2",[hashToken(token),Date.now()]);
  if (!user) return res.status(400).send("This email verification link is invalid or expired.");
  const updated = await transaction(async (client) => {
    // Serialize verified email changes with signups and Google signups so the
    // three-account maximum cannot be exceeded by simultaneous requests.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`email:${user.pending_email.toLowerCase()}`]);
    const recoveryConflict = await client.query(
      "SELECT id FROM users WHERE LOWER(recovery_email)=LOWER($1) AND id<>$2 LIMIT 1",
      [user.pending_email, user.id]
    );
    const emailCount = await client.query(
      "SELECT COUNT(*)::int AS count FROM users WHERE LOWER(email)=LOWER($1) AND id<>$2",
      [user.pending_email, user.id]
    );
    if (recoveryConflict.rowCount || emailCount.rows[0].count >= 3) return false;
    await client.query(
      "UPDATE users SET email=pending_email,email_verified=TRUE,pending_email=NULL,pending_email_hash=NULL,pending_email_expires=NULL WHERE id=$1",
      [user.id]
    );
    return true;
  });
  if (!updated) return res.status(409).send("This email cannot be assigned because it is already used or has reached the three-account limit.");
  res.send("Your ChatSpace email has been updated and verified. You can return to ChatSpace.");
});

router.post("/add-recovery-email", requireAuth, async (req,res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid recovery email." });
  const userId = req.session.user.id;
  const user = await queryOne("SELECT email FROM users WHERE id=$1",[userId]);
  if (!user) return res.status(404).json({ error: "Account not found." });
  if (email === user.email) return res.status(400).json({ error: "Recovery email must be different from your main email." });
  const conflict = await queryOne("SELECT id FROM users WHERE (LOWER(email)=LOWER($1) OR LOWER(recovery_email)=LOWER($1)) AND id<>$2",[email,userId]);
  if (conflict) return res.status(409).json({ error: "This email is already associated with another account." });
  const token=makeToken();
  await query("UPDATE users SET recovery_email=$1,recovery_email_verified=FALSE,recovery_verification_hash=$2,recovery_verification_expires=$3 WHERE id=$4",[email,hashToken(token),Date.now()+30*60*1000,userId]);
  try {
    const link=`${baseUrl()}/api/auth/verify-recovery-email?token=${encodeURIComponent(token)}`;
    await sendEmail(email,"Verify your ChatSpace recovery email",`Verify this address as your ChatSpace recovery email using this link (valid for 30 minutes):

${link}

If you did not request this, ignore this email.`);
    res.json({message:"Recovery email verification link sent."});
  } catch(error) {
    await query("UPDATE users SET recovery_email=NULL,recovery_email_verified=FALSE,recovery_verification_hash=NULL,recovery_verification_expires=NULL WHERE id=$1",[userId]);
    console.error("Recovery email error:",error.message);
    res.status(500).json({error:"Could not send the recovery email."});
  }
});

router.get("/verify-recovery-email", async (req,res) => {
  const token=typeof req.query.token==="string"?req.query.token:"";
  const user=await queryOne("SELECT id,recovery_email FROM users WHERE recovery_verification_hash=$1 AND recovery_verification_expires>$2",[hashToken(token),Date.now()]);
  if(!user) return res.status(400).send("This recovery email verification link is invalid or expired.");
  const conflict=await queryOne("SELECT id FROM users WHERE (LOWER(email)=LOWER($1) OR LOWER(recovery_email)=LOWER($1)) AND id<>$2",[user.recovery_email,user.id]);
  if(conflict) return res.status(409).send("This email is already associated with another account.");
  await query("UPDATE users SET recovery_email_verified=TRUE,recovery_verification_hash=NULL,recovery_verification_expires=NULL WHERE id=$1",[user.id]);
  res.send("Your ChatSpace recovery email has been verified.");
});

router.post("/change-password", requireAuth, async (req,res) => {
  try {
    const currentPassword=typeof req.body.currentPassword==="string"?req.body.currentPassword:"";
    const newPassword=typeof req.body.newPassword==="string"?req.body.newPassword:"";
    if(newPassword.length<8||newPassword.length>72) return res.status(400).json({error:"New password must be 8-72 characters."});
    const user=await queryOne("SELECT password_hash FROM users WHERE id=$1",[req.session.user.id]);
    if(!user) return res.status(404).json({error:"Account not found."});
    if(!(await bcrypt.compare(currentPassword,user.password_hash))) return res.status(401).json({error:"Current password is incorrect."});
    const passwordHash=await bcrypt.hash(newPassword,12);
    await query("UPDATE users SET password_hash=$1,reset_hash=NULL,reset_expires=NULL WHERE id=$2",[passwordHash,req.session.user.id]);
    res.json({message:"Password changed successfully."});
  } catch(error) {
    console.error("Change password error:",error.message);
    res.status(500).json({error:"Could not change your password."});
  }
});

module.exports = { router, sessionMiddleware, requireAuth };
