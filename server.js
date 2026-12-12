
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

// Temporary migration backup endpoint. Enable only with a long random
// BACKUP_EXPORT_TOKEN in Render. Session rows are intentionally excluded.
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
    // Keep schema and rows from one consistent SQLite read snapshot.
    const exportSnapshot = db.transaction(() => {
      const schema = db.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND tbl_name <> 'chat_sessions' ORDER BY type, name"
      ).all();
      const tables = schema.filter(item => item.type === "table");
      const data = {};
      for (const table of tables) {
        const safeName = table.name.replace(/"/g, '""');
        data[table.name] = db.prepare(`SELECT * FROM "${safeName}"`).all();
      }
      return { schema, tables, data };
    });
    const { schema, tables, data } = exportSnapshot();
    res.set({
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
      "Content-Disposition": 'attachment; filename="chatspace-sqlite-backup.json"'
    });
    return res.json({
      format: "chatspace-sqlite-export-v2",
      exportedAt: new Date().toISOString(),
      schema,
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

app.get("/api/chat/contacts", requireAuth, (req, res) => {
  try {
    const contacts = db.prepare(`
      SELECT u.id, u.username, c.archived, c.pinned, c.locked
      FROM user_contacts c JOIN users u ON u.id = c.contact_id
      WHERE c.owner_id = ?
      ORDER BY c.pinned DESC, u.username COLLATE NOCASE
    `).all(req.session.user.id);
    res.json({ contacts });
  } catch (error) {
    console.error("Contacts load error:", error.message);
    res.status(500).json({ error: "Could not load your contacts." });
  }
});

app.post("/api/chat/contacts", requireAuth, (req, res) => {
  const username = typeof req.body.username === "string" ? req.body.username.trim().slice(0, 20) : "";
  if (!username) return res.status(400).json({ error: "Enter a username." });
  const target = db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").get(username);
  const ownerId = req.session.user.id;
  if (!target || target.id === ownerId) return res.status(404).json({ error: "User not found." });
  const add = db.prepare("INSERT OR IGNORE INTO user_contacts (owner_id, contact_id, created_at) VALUES (?, ?, ?)");
  const transaction = db.transaction(() => {
    add.run(ownerId, target.id, Date.now());
    add.run(target.id, ownerId, Date.now());
  });
  transaction();
  res.json({ message: "Contact added.", contact: target });
});

app.patch("/api/chat/contacts/:id", requireAuth, (req, res) => {
  const contactId = Number(req.params.id);
  if (!Number.isSafeInteger(contactId) || !areContacts(req.session.user.id, contactId)) {
    return res.status(404).json({ error: "Contact not found." });
  }
  const allowed = ["archived", "pinned", "locked"];
  const updates = Object.keys(req.body || {}).filter(key => allowed.includes(key));
  if (!updates.length) return res.status(400).json({ error: "No valid setting supplied." });
  const values = updates.map(key => req.body[key] ? 1 : 0);
  const assignments = updates.map(key => key + " = ?").join(", ");
  db.prepare(`UPDATE user_contacts SET ${assignments} WHERE owner_id = ? AND contact_id = ?`)
    .run(...values, req.session.user.id, contactId);
  if (Object.prototype.hasOwnProperty.call(req.body || {}, "locked") && !req.body.locked) {
    db.prepare("DELETE FROM chat_lock_pins WHERE owner_id = ? AND contact_id = ?")
      .run(req.session.user.id, contactId);
  }
  res.json({ message: "Chat settings saved." });
});

app.delete("/api/chat/contacts/:id", requireAuth, (req, res) => {
  const contactId = Number(req.params.id);
  if (!Number.isSafeInteger(contactId)) return res.status(400).json({ error: "Invalid contact." });
  db.prepare("DELETE FROM user_contacts WHERE owner_id = ? AND contact_id = ?").run(req.session.user.id, contactId);
  res.json({ message: "Contact removed." });
});

app.post("/api/chat/lock-pin", requireAuth, (req, res) => {
  const contactId = Number(req.body.contactId);
  const pin = typeof req.body.pin === "string" ? req.body.pin : "";
  if (!Number.isSafeInteger(contactId) || !areContacts(req.session.user.id, contactId)) {
    return res.status(404).json({ error: "Contact not found." });
  }
  if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: "Use a 4–8 digit PIN." });
  const salt = crypto.randomBytes(16).toString("hex");
  const pinHash = crypto.scryptSync(pin, salt, 64).toString("hex");
  db.prepare(`
    INSERT INTO chat_lock_pins (owner_id, contact_id, salt, pin_hash)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_id, contact_id) DO UPDATE SET salt = excluded.salt, pin_hash = excluded.pin_hash
  `).run(req.session.user.id, contactId, salt, pinHash);
  db.prepare("UPDATE user_contacts SET locked = 1 WHERE owner_id = ? AND contact_id = ?")
    .run(req.session.user.id, contactId);
  res.json({ message: "Chat locked with your PIN." });
});

app.post("/api/chat/unlock", requireAuth, (req, res) => {
  const contactId = Number(req.body.contactId);
  const pin = typeof req.body.pin === "string" ? req.body.pin : "";
  const record = db.prepare(`
    SELECT p.salt, p.pin_hash FROM chat_lock_pins p
    JOIN user_contacts c ON c.owner_id = p.owner_id AND c.contact_id = p.contact_id
    WHERE p.owner_id = ? AND p.contact_id = ? AND c.locked = 1
  `).get(req.session.user.id, contactId);
  if (!record) return res.status(404).json({ error: "This chat is not locked." });
  const candidate = crypto.scryptSync(pin, record.salt, 64);
  const expected = Buffer.from(record.pin_hash, "hex");
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
    return res.status(401).json({ error: "Incorrect PIN." });
  }
  res.json({ unlocked: true });
});

// PUBLIC CHAT HISTORY
const historyFile = path.join(__dirname, "messages.json");
let messages = [];

try {
  if (fs.existsSync(historyFile)) {
    const saved = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    if (Array.isArray(saved)) messages = saved.slice(-200);
  }
} catch (error) {
  console.error("History load error:", error.message);
}

function saveMessages() {
  try {
    fs.writeFileSync(historyFile, JSON.stringify(messages, null, 2));
  } catch (error) {
    console.error("History save error:", error.message);
  }
}

const onlineUsers = new Map();

function formatTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit"
  });
}

function getOnlineUsers() {
  const users = new Map();

  for (const user of onlineUsers.values()) {
    users.set(user.id, {
      id: String(user.id),
      username: user.username
    });
  }

  return Array.from(users.values());
}

function sendOnlineUsers() {
  io.emit("online users", getOnlineUsers());
}

function findUser(username) {
  if (typeof username !== "string") return null;

  const clean = username.trim().slice(0, 20);
  if (!clean) return null;

  return db.prepare(`
    SELECT id, username
    FROM users
    WHERE username = ? COLLATE NOCASE
  `).get(clean);
}

function getMessage(messageId, userId) {
  return db.prepare(`
    SELECT *
    FROM private_messages
    WHERE id = ?
    AND (sender_id = ? OR recipient_id = ?)
  `).get(messageId, userId, userId);
}

function getConversationUsers(message) {
  return [message.sender_id, message.recipient_id];
}

function emitToConversation(message, event, data) {
  for (const id of getConversationUsers(message)) {
    io.to(`user:${id}`).emit(event, data);
  }
}

function messageObject(message, currentUserId) {
  const reactions = db.prepare(`
    SELECT user_id, emoji
    FROM message_reactions
    WHERE message_id = ?
  `).all(message.id);

  const read = db.prepare(`
    SELECT 1
    FROM message_receipts
    WHERE message_id = ?
    LIMIT 1
  `).get(message.id);

  const reply = message.reply_to
    ? db.prepare(`
        SELECT id, text, sender_id
        FROM private_messages
        WHERE id = ?
      `).get(message.reply_to)
    : null;

  const sender = db.prepare(
    "SELECT username FROM users WHERE id = ?"
  ).get(message.sender_id);

  return {
    id: message.id,
    from: sender?.username || "User",
    text: message.deleted_at ? "This message was deleted." : message.text,
    time: formatTime(message.created_at),
    created_at: message.created_at,
    mine: message.sender_id === currentUserId,
    edited: Boolean(message.edited_at),
    deleted: Boolean(message.deleted_at),
    replyTo: reply ? {
      id: reply.id,
      text: reply.text,
      username: db.prepare(
        "SELECT username FROM users WHERE id = ?"
      ).get(reply.sender_id)?.username || "User"
    } : null,
    reactions,
    read: Boolean(read),
    pinned: Boolean(db.prepare(
      "SELECT 1 FROM pinned_messages WHERE message_id = ?"
    ).get(message.id))
  };
}

io.on("connection", socket => {
  const user = socket.user;
  const room = `user:${user.id}`;

  socket.join(room);
  socket.unlockedChats = new Set();
  onlineUsers.set(socket.id, user);

  console.log("Connected:", user.username);

  socket.emit("chat history", messages);
  sendOnlineUsers();

  // GENERAL CHAT
  socket.on("chat message", data => {
    if (typeof data?.text !== "string") return;

    const text = data.text.trim().slice(0, 1000);
    if (!text) return;

    const timestamp = Date.now();

    const message = {
      id: `${timestamp}-${socket.id}`,
      username: user.username,
      text,
      time: formatTime(timestamp)
    };

    messages.push(message);
    messages = messages.slice(-200);

    saveMessages();
    io.emit("chat message", message);
  });

  // Unlock a protected conversation for this connection.
  socket.on("unlock private chat", data => {
    const other = findUser(data?.username);
    if (!other || !areContacts(user.id, other.id) || !isChatLocked(user.id, other.id)) return;
    if (verifyChatPin(user.id, other.id, data?.pin)) {
      socket.unlockedChats.add(String(other.id));
      socket.emit("private chat unlocked", {username: other.username});
    } else {
      socket.emit("private message error", {error: "Incorrect chat PIN."});
    }
  });

  // PRIVATE MESSAGE
  socket.on("private message", data => {
    if (typeof data?.to !== "string" ||
        typeof data?.text !== "string") return;

    const recipient = findUser(data.to);
    const text = data.text.trim().slice(0, 1000);

    if (!recipient || recipient.id === user.id || !text || !areContacts(user.id, recipient.id)) {
      socket.emit("private message error", {
        error: "Invalid recipient or message."
      });
      return;
    }

    if (isChatLocked(user.id, recipient.id) && !socket.unlockedChats.has(String(recipient.id))) {
      socket.emit("private message error", {error: "Unlock this chat before sending messages."});
      return;
    }

    let replyTo = null;

    if (data.replyTo != null) {
      const reply = getMessage(Number(data.replyTo), user.id);

      if (!reply ||
          !(
            (reply.sender_id === user.id &&
             reply.recipient_id === recipient.id) ||
            (reply.sender_id === recipient.id &&
             reply.recipient_id === user.id)
          )) {
        socket.emit("private message error", {
          error: "The message you are replying to is unavailable."
        });
        return;
      }

      replyTo = reply.id;
    }

    const timestamp = Date.now();

    try {
      const result = db.prepare(`
        INSERT INTO private_messages
          (sender_id, recipient_id, text, created_at, reply_to)
        VALUES (?, ?, ?, ?, ?)
      `).run(user.id, recipient.id, text, timestamp, replyTo);

      const saved = getMessage(result.lastInsertRowid, user.id);

      emitToConversation(saved, "private message", {
        ...messageObject(saved, recipient.id),
        mine: false
      });

      socket.emit("private message sent", {
        ...messageObject(saved, user.id),
        mine: true
      });

    } catch (error) {
      console.error("Private message error:", error.message);
      socket.emit("private message error", {
        error: "Could not save your message."
      });
    }
  });

  // PRIVATE HISTORY
  socket.on("get private history", data => {
    if (typeof data?.username !== "string") return;

    const other = findUser(data.username);

    if (!other || other.id === user.id || !areContacts(user.id, other.id)) {
      socket.emit("private history", {
        username: data.username,
        messages: []
      });
      return;
    }

    if (isChatLocked(user.id, other.id) && !socket.unlockedChats.has(String(other.id))) {
      socket.emit("private message error", {error: "Unlock this chat before opening it."});
      return;
    }

    const history = db.prepare(`
      SELECT *
      FROM private_messages
      WHERE
        (sender_id = ? AND recipient_id = ?)
        OR
        (sender_id = ? AND recipient_id = ?)
      ORDER BY id DESC
      LIMIT 200
    `).all(user.id, other.id, other.id, user.id).reverse();

    socket.emit("private history", {
      username: other.username,
      messages: history.map(message =>
        messageObject(message, user.id)
      )
    });
  });

  // EDIT A MESSAGE
  socket.on("edit private message", data => {
    const id = Number(data?.id);
    const text = typeof data?.text === "string"
      ? data.text.trim().slice(0, 1000)
      : "";

    if (!Number.isSafeInteger(id) || !text) return;

    const message = getMessage(id, user.id);

    if (!message ||
        message.sender_id !== user.id ||
        message.deleted_at) return;

    db.prepare(`
      UPDATE private_messages
      SET text = ?, edited_at = ?
      WHERE id = ? AND sender_id = ?
    `).run(text, Date.now(), id, user.id);

    const updated = getMessage(id, user.id);

    emitToConversation(updated, "private message updated", {
      id,
      text,
      edited: true
    });
  });

  // DELETE A MESSAGE
  socket.on("delete private message", data => {
    const id = Number(data?.id);

    if (!Number.isSafeInteger(id)) return;

    const message = getMessage(id, user.id);

    if (!message || message.sender_id !== user.id) return;

    db.prepare(`
      UPDATE private_messages
      SET text = '', deleted_at = ?
      WHERE id = ? AND sender_id = ?
    `).run(Date.now(), id, user.id);

    db.prepare(
      "DELETE FROM message_reactions WHERE message_id = ?"
    ).run(id);

    db.prepare(
      "DELETE FROM pinned_messages WHERE message_id = ?"
    ).run(id);

    emitToConversation(message, "private message deleted", { id });
  });

  // REACT TO A MESSAGE
  socket.on("react to private message", data => {
    const id = Number(data?.id);
    const emoji = data?.emoji;

    const allowed = [
      "❤️", "😂", "😮", "😢", "👍", "👎",
      "🔥", "👏", "🎉", "🙏"
    ];

    if (!Number.isSafeInteger(id) || !allowed.includes(emoji)) return;

    const message = getMessage(id, user.id);

    if (!message || message.deleted_at) return;

    const existing = db.prepare(`
      SELECT id, emoji
      FROM message_reactions
      WHERE message_id = ? AND user_id = ?
    `).get(id, user.id);

    if (existing?.emoji === emoji) {
      db.prepare(`
        DELETE FROM message_reactions
        WHERE message_id = ? AND user_id = ?
      `).run(id, user.id);
    } else {
      db.prepare(`
        INSERT INTO message_reactions (message_id, user_id, emoji)
        VALUES (?, ?, ?)
        ON CONFLICT(message_id, user_id)
        DO UPDATE SET emoji = excluded.emoji
      `).run(id, user.id, emoji);
    }

    const reactions = db.prepare(`
      SELECT user_id, emoji
      FROM message_reactions
      WHERE message_id = ?
    `).all(id);

    emitToConversation(message, "private message reactions", {
      id,
      reactions
    });
  });

  // READ RECEIPT
  socket.on("read private messages", data => {
    const other = findUser(data?.username);

    if (!other || other.id === user.id) return;

    const unreadMessages = db.prepare(`
      SELECT id
      FROM private_messages
      WHERE sender_id = ?
      AND recipient_id = ?
      AND id <= ?
    `).all(other.id, user.id, Number(data?.upToId) || 0);

    const insertReceipt = db.prepare(`
      INSERT OR IGNORE INTO message_receipts
        (message_id, user_id, read_at)
      VALUES (?, ?, ?)
    `);

    const timestamp = Date.now();

    const transaction = db.transaction(rows => {
      for (const row of rows) {
        insertReceipt.run(row.id, user.id, timestamp);
      }
    });

    transaction(unreadMessages);

    io.to(`user:${other.id}`).emit("private messages read", {
      username: user.username,
      upToId: Number(data?.upToId) || 0
    });
  });

  // PIN / UNPIN A PRIVATE MESSAGE
  socket.on("toggle pin private message", data => {
    const id = Number(data?.id);
    if (!Number.isSafeInteger(id)) return;

    const message = getMessage(id, user.id);

    if (!message || message.deleted_at) return;

    const existing = db.prepare(
      "SELECT message_id FROM pinned_messages WHERE message_id = ?"
    ).get(id);

    if (existing) {
      db.prepare(
        "DELETE FROM pinned_messages WHERE message_id = ?"
      ).run(id);
    } else {
      db.prepare(`
        INSERT INTO pinned_messages (message_id, pinned_by, pinned_at)
        VALUES (?, ?, ?)
      `).run(id, user.id, Date.now());
    }

    const pinned = !existing;

    emitToConversation(message, "private message pin changed", {
      id,
      pinned
    });
  });

  // TYPING
  socket.on("typing", data => {
    const recipient = findUser(data?.to);
    if (!recipient || recipient.id === user.id) return;

    io.to(`user:${recipient.id}`).emit("user typing", {
      username: user.username
    });
  });

  socket.on("stop typing", data => {
    const recipient = findUser(data?.to);
    if (!recipient || recipient.id === user.id) return;

    io.to(`user:${recipient.id}`).emit("user stopped typing", {
      username: user.username
    });
  });

  socket.on("disconnect", () => {
    onlineUsers.delete(socket.id);
    sendOnlineUsers();
    console.log("Disconnected:", user.username);
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Chat server running on port ${PORT}`);
});
