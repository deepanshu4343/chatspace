require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { Server } = require("socket.io");

const {
  router: authRouter,
  sessionMiddleware,
  requireAuth,
  db
} = require("./auth");

if (!process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET is missing from Environment Variables");
}

const reelsRouter = require("./reels");

const app = express();
app.set("trust proxy", 1);

app.use(express.json({ limit: "10kb" }));
app.use(sessionMiddleware);

// Temporary migration backup endpoint. Enable only by setting a long random
// BACKUP_EXPORT_TOKEN in Render. It exports application tables, never sessions.
app.get("/_ops/sqlite-backup", (req, res) => {
  const expected = process.env.BACKUP_EXPORT_TOKEN || "";
  const supplied = req.get("authorization") || "";
  const expectedHeader = `Bearer ${expected}`;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expectedHeader);

  if (expected.length < 32 || left.length !== right.length ||
      !require("crypto").timingSafeEqual(left, right)) {
    return res.status(404).json({ error: "Not found." });
  }

  try {
    const tables = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'chat_sessions' ORDER BY name"
    ).all();

    const data = {};
    for (const table of tables) {
      const safeName = table.name.replace(/"/g, '""');
      data[table.name] = db.prepare(`SELECT * FROM "${safeName}"`).all();
    }

    res.set({
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
      "Content-Disposition": 'attachment; filename="chatspace-sqlite-backup.json"'
    });
    return res.json({
      format: "chatspace-sqlite-export-v1",
      exportedAt: new Date().toISOString(),
      tables: tables.map(({ name, sql }) => ({ name, createSql: sql })),
      data
    });
  } catch (error) {
    console.error("SQLite backup export failed:", error.message);
    return res.status(500).json({ error: "Backup export failed." });
  }
});

app.use("/api/auth", authRouter);
app.use(reelsRouter);
app.use("/public", express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  if (req.session?.user) return res.redirect("/chat");
  res.sendFile(path.join(__dirname, "auth.html"));
});

app.get("/chat", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "chat.html"));
});

app.get("/stories", requireAuth, (req, res) => {
  res.redirect("/chat#stories");
});

app.get("/reels", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "reels.html"));
});

app.get("/creator-studio/login", (req, res) => {
  if (req.session.user) return res.redirect("/creator-studio");
  res.sendFile(path.join(__dirname, "creator-studio-login.html"));
});

app.get("/creator-studio", (req, res) => {
  if (!req.session.user) return res.redirect("/creator-studio/login");
  res.sendFile(path.join(__dirname, "creator-studio.html"));
});

const server = http.createServer(app);
const io = new Server(server);

io.engine.use(sessionMiddleware);

io.use((socket, next) => {
  const account = socket.request.session?.user;
  const username = typeof account?.username === "string"
    ? account.username.trim()
    : "";

  if (!username) {
    return next(new Error("Please log in again."));
  }

  // Resolve by username rather than a potentially stale SQLite ID.
  const user = db.prepare(
    "SELECT id, username FROM users WHERE username = ? COLLATE NOCASE"
  ).get(username);

  if (!user) {
    return next(new Error("Account not found. Please log in again."));
  }

  account.id = user.id;
  account.username = user.username;
  socket.user = user;
  next();
});

// DATABASE
db.exec(`
  CREATE TABLE IF NOT EXISTS private_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    recipient_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS private_messages_conversation
  ON private_messages(sender_id, recipient_id, id);

  CREATE TABLE IF NOT EXISTS message_reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    UNIQUE(message_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS message_receipts (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY(message_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS pinned_messages (
    message_id INTEGER PRIMARY KEY,
    pinned_by INTEGER NOT NULL,
    pinned_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_contacts (
    owner_id INTEGER NOT NULL,
    contact_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    locked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner_id, contact_id)
  );

  CREATE TABLE IF NOT EXISTS chat_lock_pins (
    owner_id INTEGER NOT NULL,
    contact_id INTEGER NOT NULL,
    salt TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    PRIMARY KEY(owner_id, contact_id)
  );

  CREATE TABLE IF NOT EXISTS chat_contacts_migration (
    id INTEGER PRIMARY KEY
  );
`);

// Safe migrations for existing databases.
const columns = db.prepare(
  "PRAGMA table_info(private_messages)"
).all().map(column => column.name);

if (!columns.includes("edited_at")) {
  db.exec("ALTER TABLE private_messages ADD COLUMN edited_at INTEGER");
}

if (!columns.includes("deleted_at")) {
  db.exec("ALTER TABLE private_messages ADD COLUMN deleted_at INTEGER");
}

if (!columns.includes("reply_to")) {
  db.exec("ALTER TABLE private_messages ADD COLUMN reply_to INTEGER");
}

// CONTACTS, ARCHIVE, PIN AND CHAT LOCK
const crypto = require("crypto");

// Preserve access to conversations that existed before the contacts feature.
// Run this migration once only, so users can remove contacts permanently afterwards.
const contactsMigrated = db.prepare("SELECT id FROM chat_contacts_migration WHERE id = 1").get();
if (!contactsMigrated) {
  const migrateLegacyContacts = db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO user_contacts (owner_id, contact_id, created_at)
      SELECT a.id, b.id, ?
      FROM users a CROSS JOIN users b
      WHERE a.id != b.id
    `).run(Date.now());
    db.prepare("INSERT INTO chat_contacts_migration (id) VALUES (1)").run();
  });
  migrateLegacyContacts();
}

function areContacts(firstId, secondId) {
  return Boolean(db.prepare(
    "SELECT 1 FROM user_contacts WHERE owner_id = ? AND contact_id = ?"
  ).get(firstId, secondId));
}

function isChatLocked(ownerId, contactId) {
  return Boolean(db.prepare(
    "SELECT 1 FROM user_contacts WHERE owner_id = ? AND contact_id = ? AND locked = 1"
  ).get(ownerId, contactId));
}

function verifyChatPin(ownerId, contactId, pin) {
  const record = db.prepare(
    "SELECT salt, pin_hash FROM chat_lock_pins WHERE owner_id = ? AND contact_id = ?"
  ).get(ownerId, contactId);
  if (!record || typeof pin !== "string") return false;
  const candidate = crypto.scryptSync(pin, record.salt, 64);
  const expected = Buffer.from(record.pin_hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

