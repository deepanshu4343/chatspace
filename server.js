"use strict";

require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { router: authRouter, sessionMiddleware, requireAuth } = require("./auth-postgres");
const { queryOne, queryMany, query, initializeDatabase } = require("./postgres");
const contacts = require("./repositories/contacts");
const messages = require("./repositories/messages");
const publicMessages = require("./repositories/public-messages");
const reelsRouter = require("./routes/reels-postgres");
const videosRouter = require("./routes/videos-postgres");

if (!process.env.SESSION_SECRET) throw new Error("SESSION_SECRET is missing from Environment Variables");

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
app.use(videosRouter);
app.use("/public", express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  if (req.session?.user) return res.redirect("/chat");
  res.sendFile(path.join(__dirname, "auth.html"));
});
app.get("/chat", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "chat.html")));
app.get("/discover", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "discover.html")));
app.get("/communities", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "communities.html")));
app.get("/notifications", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "notifications.html")));
app.get("/profile", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "profile.html")));
app.get("/saved", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "saved.html")));
app.get("/memories", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "memories.html")));
app.get("/live", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "live.html")));
app.get("/help", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "help.html")));

app.get("/map", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "map.html")));
app.get("/streaks", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "streaks.html")));
app.get("/calls", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "calls.html")));
app.get("/groups", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "groups.html")));
app.get("/lenses", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "lenses.html")));
app.get("/analytics", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "analytics.html")));
app.get("/close-friends", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "close-friends.html")));
app.get("/broadcast-channels", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "broadcast-channels.html")));
app.get("/stories", requireAuth, (req, res) => res.redirect("/chat#stories"));
app.get("/reels", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "reels.html")));
app.get("/videos", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "videos.html")));
app.get("/creator-studio/login", (req, res) => res.sendFile(path.join(__dirname, "creator-studio-login.html")));
app.get("/creator-studio", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "creator-studio.html")));

// Contacts / Friends API. Contacts are mutual, so both people can start a chat.
app.get("/api/chat/contacts", requireAuth, async (req, res) => {
  try {
    res.json({ contacts: await contacts.listContacts(req.session.user.id) });
  } catch (error) {
    console.error("Contacts load error:", error.message);
    res.status(500).json({ error: "Could not load your contacts." });
  }
});

app.post("/api/chat/contacts", requireAuth, async (req, res) => {
  try {
    const username = typeof req.body?.username === "string" ? req.body.username.trim().slice(0, 20) : "";
    if (!username) return res.status(400).json({ error: "Enter a username." });
    const target = await queryOne(
      "SELECT id, username FROM users WHERE LOWER(username)=LOWER($1)",
      [username]
    );
    const ownerId = Number(req.session.user.id);
    if (!target || Number(target.id) === ownerId) return res.status(404).json({ error: "User not found." });
    await contacts.addContact(ownerId, Number(target.id));
    res.json({ message: "Contact added.", contact: { id: Number(target.id), username: target.username } });
  } catch (error) {
    console.error("Add contact error:", error.message);
    res.status(500).json({ error: "Could not add this contact." });
  }
});

app.patch("/api/chat/contacts/:id", requireAuth, async (req, res) => {
  try {
    const contactId = Number(req.params.id);
    const ownerId = Number(req.session.user.id);
    if (!Number.isSafeInteger(contactId) || !(await contacts.areContacts(ownerId, contactId))) {
      return res.status(404).json({ error: "Contact not found." });
    }
    const updates = {};
    for (const key of ["archived", "pinned", "locked"]) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) updates[key] = Boolean(req.body[key]);
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: "No valid setting supplied." });
    await contacts.updateContact(ownerId, contactId, updates);
    res.json({ message: "Chat settings saved." });
  } catch (error) {
    console.error("Contact update error:", error.message);
    res.status(500).json({ error: "Could not save chat settings." });
  }
});

app.delete("/api/chat/contacts/:id", requireAuth, async (req, res) => {
  try {
    const contactId = Number(req.params.id);
    if (!Number.isSafeInteger(contactId)) return res.status(400).json({ error: "Invalid contact." });
    await contacts.removeContact(Number(req.session.user.id), contactId);
    res.json({ message: "Contact removed." });
  } catch (error) {
    console.error("Contact removal error:", error.message);
    res.status(500).json({ error: "Could not remove contact." });
  }
});

app.post("/api/chat/lock-pin", requireAuth, async (req, res) => {
  try {
    const contactId = Number(req.body?.contactId);
    const pin = typeof req.body?.pin === "string" ? req.body.pin : "";
    const ownerId = Number(req.session.user.id);
    if (!Number.isSafeInteger(contactId) || !(await contacts.areContacts(ownerId, contactId))) {
      return res.status(404).json({ error: "Contact not found." });
    }
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: "Use a 4–8 digit PIN." });
    const salt = crypto.randomBytes(16).toString("hex");
    const pinHash = crypto.scryptSync(pin, salt, 64).toString("hex");
    await contacts.setChatPin(ownerId, contactId, salt, pinHash);
    res.json({ message: "Chat locked with your PIN." });
  } catch (error) {
    console.error("Set chat PIN error:", error.message);
    res.status(500).json({ error: "Could not lock this chat." });
  }
});

app.post("/api/chat/unlock", requireAuth, async (req, res) => {
  try {
    const contactId = Number(req.body?.contactId);
    const pin = typeof req.body?.pin === "string" ? req.body.pin : "";
    const ownerId = Number(req.session.user.id);
    if (!Number.isSafeInteger(contactId)) return res.status(400).json({ error: "Invalid contact." });
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: "Enter your 4–8 digit chat PIN." });
    const result = await verifyChatPin(ownerId, contactId, pin);
    if (result.missing) return res.status(404).json({ error: "This chat is not locked." });
    if (result.locked) return res.status(429).json({ error: "Too many incorrect PIN attempts. Try again in 15 minutes." });
    if (!result.ok) return res.status(401).json({
      error: result.invalid ? "Enter your 4–8 digit chat PIN." : "Incorrect PIN.",
      attemptsRemaining: result.attemptsRemaining
    });
    res.json({ unlocked: true });
  } catch (error) {
    console.error("Unlock chat error:", error.message);
    res.status(500).json({ error: "Could not unlock this chat." });
  }
});

const server = http.createServer(app);
const io = new Server(server);
io.engine.use(sessionMiddleware);

io.use(async (socket, next) => {
  try {
    const sessionUser = socket.request.session?.user;
    if (!sessionUser?.id && (typeof sessionUser?.username !== "string" || !sessionUser.username.trim())) {
      return next(new Error("Please log in again."));
    }
    // Use the immutable account ID so an older active session survives a
    // username change. Username lookup is only for pre-migration sessions.
    const user = sessionUser.id
      ? await queryOne("SELECT id, username FROM users WHERE id=$1", [sessionUser.id])
      : await queryOne("SELECT id, username FROM users WHERE LOWER(username)=LOWER($1)", [sessionUser.username.trim()]);
    if (!user) return next(new Error("Account not found. Please log in again."));
    socket.user = { id: Number(user.id), username: user.username };
    socket.request.session.user = socket.user;
    next();
  } catch (error) {
    console.error("Socket authentication error:", error.message);
    next(new Error("Chat service temporarily unavailable."));
  }
});

const onlineUsers = new Map();
const formatTime = timestamp => new Date(Number(timestamp)).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
function onlineList() {
  const unique = new Map();
  for (const user of onlineUsers.values()) unique.set(user.id, { id: String(user.id), username: user.username });
  return [...unique.values()];
}
const emojiGraphemeSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
const singleEmojiPattern = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)/u;
function isSingleEmoji(value) {
  if (typeof value !== "string" || !value || value.length > 32 || !singleEmojiPattern.test(value)) return false;
  if (emojiGraphemeSegmenter) return [...emojiGraphemeSegmenter.segment(value)].length === 1;
  return Array.from(value).length <= 8;
}
function emitConversation(message, event, payload) {
  io.to("user:" + message.sender_id).emit(event, payload);
  io.to("user:" + message.recipient_id).emit(event, payload);
}
async function getAllowedOther(userId, username) {
  const other = await messages.findUser(username);
  if (!other || Number(other.id) === Number(userId)) return null;
  if (!(await contacts.areContacts(Number(userId), Number(other.id)))) return null;
  return { id: Number(other.id), username: other.username };
}
async function verifyChatPin(ownerId, contactId, pin) {
  if (typeof pin !== "string" || !/^\d{4,8}$/.test(pin)) return { ok: false, invalid: true };
  const record = await contacts.getChatPin(ownerId, contactId);
  if (!record) return { ok: false, missing: true };
  const now = Date.now();
  if (record.pin_locked_until && Number(record.pin_locked_until) > now) {
    return { ok: false, locked: true, retryAt: Number(record.pin_locked_until) };
  }
  const candidate = crypto.scryptSync(pin, record.salt, 64);
  const expected = Buffer.from(record.pin_hash, "hex");
  if (candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)) {
    await contacts.resetChatPinFailures(ownerId, contactId);
    return { ok: true };
  }
  const failure = await contacts.recordChatPinFailure(ownerId, contactId, now);
  return {
    ok: false,
    locked: Boolean(failure?.pin_locked_until && Number(failure.pin_locked_until) > now),
    attemptsRemaining: Math.max(0, 5 - Number(failure?.pin_attempt_count || 0))
  };
}

io.on("connection", socket => {
  const user = socket.user;
  const room = "user:" + user.id;
  socket.join(room);
  socket.unlockedChats = new Set();
  onlineUsers.set(socket.id, user);
  socket.emit("chat history", []);
  publicMessages.listRecent().then(history => socket.emit("chat history", history))
    .catch(error => console.error("Public chat history error:", error.message));
  io.emit("online users", onlineList());

  socket.on("chat message", async data => {
    try {
      const text = typeof data?.text === "string" ? data.text.trim().slice(0, 1000) : "";
      if (!text) return;
      const saved = await publicMessages.insert(user.id, user.username, text);
      await publicMessages.prune();
      io.emit("chat message", saved);
    } catch (error) {
      console.error("Public message error:", error.message);
      socket.emit("private message error", { error: "Could not save your message." });
    }
  });

  socket.on("unlock private chat", async data => {
    try {
      const other = await getAllowedOther(user.id, data?.username);
      if (!other || !(await contacts.isChatLocked(user.id, other.id))) return;
      const result = await verifyChatPin(user.id, other.id, data?.pin);
      if (result.ok) {
        socket.unlockedChats.add(String(other.id));
        socket.emit("private chat unlocked", { username: other.username });
      } else {
        socket.emit("private message error", {
          error: result.locked ? "Too many incorrect PIN attempts. Try again in 15 minutes." :
            result.invalid ? "Enter your 4–8 digit chat PIN." : "Incorrect chat PIN.",
          attemptsRemaining: result.attemptsRemaining
        });
      }
    } catch (error) { console.error("Unlock socket error:", error.message); }
  });

  socket.on("private message", async data => {
    try {
      if (typeof data?.to !== "string" || typeof data?.text !== "string") return;
      const recipient = await getAllowedOther(user.id, data.to);
      const text = data.text.trim().slice(0, 1000);
      if (!recipient || !text) {
        socket.emit("private message error", { error: "Invalid recipient or message." });
        return;
      }
      if (await contacts.isChatLocked(user.id, recipient.id) && !socket.unlockedChats.has(String(recipient.id))) {
        socket.emit("private message error", { error: "Unlock this chat before sending messages." });
        return;
      }
      let replyTo = null;
      if (data.replyTo != null) {
        const reply = await messages.getMessage(Number(data.replyTo), user.id);
        if (!reply || !((Number(reply.sender_id) === user.id && Number(reply.recipient_id) === recipient.id) ||
          (Number(reply.sender_id) === recipient.id && Number(reply.recipient_id) === user.id))) {
          socket.emit("private message error", { error: "The message you are replying to is unavailable." });
          return;
        }
        replyTo = reply.id;
      }
      const saved = await messages.insertMessage(user.id, recipient.id, text, Date.now(), replyTo);
      const recipientPayload = await messages.serializeMessage(saved, recipient.id);
      const senderPayload = await messages.serializeMessage(saved, user.id);
      io.to("user:" + recipient.id).emit("private message", { ...recipientPayload, mine: false });
      const clientId = typeof data.clientId === "string" && data.clientId.length <= 64 ? data.clientId : null;
      socket.emit("private message sent", {
        ...senderPayload,
        mine: true,
        to: recipient.username,
        clientId
      });
    } catch (error) {
      console.error("Private message error:", error.message);
      socket.emit("private message error", { error: "Could not save your message." });
    }
  });


  socket.on("sticker animation", async data => {
    try {
      const messageId=Number(data?.id);
      const effect=data?.effect==="special"?"special":"tap";
      if(!Number.isSafeInteger(messageId)||messageId<1)return;
      const message=await messages.getMessage(messageId,user.id);
      if(!message)return;
      const text=String(message.text||"");
      if(!/^\[\[CHATSPACE_STICKER_V1:.+\]\]$/.test(text))return;
      const senderId=Number(message.sender_id),recipientId=Number(message.recipient_id);
      if(senderId!==user.id&&recipientId!==user.id)return;
      const otherId=senderId===user.id?recipientId:senderId;
      if(await contacts.isChatLocked(user.id,otherId)&&!socket.unlockedChats.has(String(otherId)))return;
      io.to("user:"+user.id).to("user:"+otherId).emit("sticker animation",{id:messageId,effect});
    } catch(error) { console.error("Sticker animation error:",error.message); }
  });

  socket.on("emoji animation", async data => {
    try {
      const messageId = Number(data?.id);
      const emoji = typeof data?.emoji === "string" ? data.emoji : "";
      if (!Number.isSafeInteger(messageId) || messageId < 1 || !isSingleEmoji(emoji)) return;
      const now = Date.now();
      socket.data.emojiAnimationTimes ||= new Map();
      const last = socket.data.emojiAnimationTimes.get(messageId) || 0;
      if (now - last < 140) return;
      socket.data.emojiAnimationTimes.set(messageId, now);
      if (socket.data.emojiAnimationTimes.size > 80) socket.data.emojiAnimationTimes.delete(socket.data.emojiAnimationTimes.keys().next().value);
      const message = await messages.getMessage(messageId, user.id);
      if (!message || message.deleted_at || String(message.text || "") !== emoji) return;
      const senderId = Number(message.sender_id), recipientId = Number(message.recipient_id);
      if (senderId !== user.id && recipientId !== user.id) return;
      const otherId = senderId === user.id ? recipientId : senderId;
      if (await contacts.isChatLocked(user.id, otherId) && !socket.unlockedChats.has(String(otherId))) return;
      const effect = data?.effect === "combo" ? "combo" : "tap";
      const eventId = messageId + ":" + user.id + ":" + now + ":" + Math.random().toString(36).slice(2, 7);
      io.to("user:" + user.id).to("user:" + otherId).emit("emoji animation", { id: messageId, emoji, effect, eventId });
    } catch (error) {
      console.error("Emoji animation error:", error.message);
    }
  });

  socket.on("get private history", async data => {
    try {
      if (typeof data?.username !== "string") return;
      const other = await getAllowedOther(user.id, data.username);
      if (!other) {
        socket.emit("private history", { username: data.username, messages: [] });
        return;
      }
      if (await contacts.isChatLocked(user.id, other.id) && !socket.unlockedChats.has(String(other.id))) {
        socket.emit("private message error", { error: "Unlock this chat before opening it." });
        return;
      }
      const history = await messages.listConversation(user.id, other.id, 200);
      const serialized = await Promise.all(history.map(message => messages.serializeMessage(message, user.id)));
      socket.emit("private history", { username: other.username, messages: serialized });
    } catch (error) {
      console.error("Private history error:", error.message);
      socket.emit("private message error", { error: "Could not load this conversation." });
    }
  });

  socket.on("edit private message", async data => {
    try {
      const id = Number(data?.id);
      const text = typeof data?.text === "string" ? data.text.trim().slice(0, 1000) : "";
      if (!Number.isSafeInteger(id) || !text) return;
      const message = await messages.getMessage(id, user.id);
      if (!message || Number(message.sender_id) !== user.id || message.deleted_at) return;
      const updated = await messages.updateMessageText(id, user.id, text, Date.now());
      if (updated) emitConversation(updated, "private message updated", { id, text, edited: true });
    } catch (error) { console.error("Edit message error:", error.message); }
  });

  socket.on("delete private message", async data => {
    try {
      const id = Number(data?.id);
      if (!Number.isSafeInteger(id)) return;
      const message = await messages.deleteMessage(id, user.id, Date.now());
      if (message) emitConversation(message, "private message deleted", { id });
    } catch (error) { console.error("Delete message error:", error.message); }
  });

  socket.on("react to private message", async data => {
    try {
      const id = Number(data?.id);
      const reactionEmoji = typeof data?.emoji === "string" ? data.emoji : "";
      if (!Number.isSafeInteger(id) || !isSingleEmoji(reactionEmoji)) return;
      const message = await messages.getMessage(id, user.id);
      if (!message || message.deleted_at) return;
      const reactions = await messages.toggleReaction(id, user.id, reactionEmoji);
      const normalizedReactions = reactions.map(row => ({ ...row, user_id: Number(row.user_id) }));
      const reacted = normalizedReactions.some(row => Number(row.user_id) === user.id && row.emoji === reactionEmoji);
      emitConversation(message, "private message reactions", {
        id, reactions: normalizedReactions,
        changedEmoji: reacted ? reactionEmoji : null,
        eventId: reacted ? (id + ":" + user.id + ":" + Date.now() + ":" + Math.random().toString(36).slice(2, 8)) : null
      });
    } catch (error) { console.error("Reaction error:", error.message); }
  });

  socket.on("read private messages", async data => {
    try {
      const other = await getAllowedOther(user.id, data?.username);
      if (!other) return;
      const upToId = Number(data?.upToId) || 0;
      await messages.markRead(other.id, user.id, upToId, Date.now());
      io.to("user:" + other.id).emit("private messages read", { username: user.username, upToId });
    } catch (error) { console.error("Read receipt error:", error.message); }
  });

  socket.on("toggle pin private message", async data => {
    try {
      const id = Number(data?.id);
      if (!Number.isSafeInteger(id)) return;
      const message = await messages.getMessage(id, user.id);
      if (!message || message.deleted_at) return;
      const pinned = await messages.togglePinned(id, user.id, Date.now());
      emitConversation(message, "private message pin changed", { id, pinned });
    } catch (error) { console.error("Pin message error:", error.message); }
  });

  socket.on("typing", async data => {
    const other = await getAllowedOther(user.id, data?.to).catch(() => null);
    if (other) io.to("user:" + other.id).emit("user typing", { username: user.username });
  });
  socket.on("stop typing", async data => {
    const other = await getAllowedOther(user.id, data?.to).catch(() => null);
    if (other) io.to("user:" + other.id).emit("user stopped typing", { username: user.username });
  });

  socket.on("disconnect", () => {
    onlineUsers.delete(socket.id);
    io.emit("online users", onlineList());
  });
});

const PORT = process.env.PORT || 3000;
initializeDatabase()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => console.log("ChatSpace PostgreSQL server running on port " + PORT));
  })
  .catch(error => {
    console.error("ChatSpace PostgreSQL startup failed:", error.message);
    process.exitCode = 1;
  });
