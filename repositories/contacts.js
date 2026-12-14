"use strict";

const { query, queryOne, queryMany, transaction } = require("../postgres");

async function listContacts(ownerId) {
  const rows = await queryMany(
    `SELECT u.id, u.username, c.archived, c.pinned, c.locked
       FROM user_contacts c
       JOIN users u ON u.id = c.contact_id
      WHERE c.owner_id = $1
      ORDER BY c.pinned DESC, LOWER(u.username)`,
    [ownerId]
  );
  return rows.map(row => ({ ...row, id: Number(row.id), archived: Boolean(row.archived), pinned: Boolean(row.pinned), locked: Boolean(row.locked) }));
}

async function areContacts(firstId, secondId) {
  const row = await queryOne(
    "SELECT 1 FROM user_contacts WHERE owner_id=$1 AND contact_id=$2",
    [firstId, secondId]
  );
  return Boolean(row);
}

async function isChatLocked(ownerId, contactId) {
  const row = await queryOne(
    "SELECT 1 FROM user_contacts WHERE owner_id=$1 AND contact_id=$2 AND locked=1",
    [ownerId, contactId]
  );
  return Boolean(row);
}

async function addContact(ownerId, contactId) {
  await transaction(async (client) => {
    await client.query(
      "INSERT INTO user_contacts(owner_id,contact_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [ownerId, contactId, Date.now()]
    );
    await client.query(
      "INSERT INTO user_contacts(owner_id,contact_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [contactId, ownerId, Date.now()]
    );
  });
}

async function updateContact(ownerId, contactId, updates) {
  const allowed = new Set(["archived", "pinned", "locked"]);
  const entries = Object.entries(updates).filter(([key]) => allowed.has(key));
  if (!entries.length) return false;
  const assignments = entries.map(([key], i) => `${key}=$${i + 1}`);
  const values = entries.map(([, value]) => value ? 1 : 0);
  values.push(ownerId, contactId);
  await query(
    `UPDATE user_contacts SET ${assignments.join(", ")}
      WHERE owner_id=$${values.length - 1} AND contact_id=$${values.length}`,
    values
  );
  if (Object.prototype.hasOwnProperty.call(updates, "locked") && !updates.locked) {
    await query("DELETE FROM chat_lock_pins WHERE owner_id=$1 AND contact_id=$2", [ownerId, contactId]);
  }
  return true;
}

async function removeContact(ownerId, contactId) {
  await transaction(async (client) => {
    await client.query(
      "DELETE FROM user_contacts WHERE (owner_id=$1 AND contact_id=$2) OR (owner_id=$2 AND contact_id=$1)",
      [ownerId, contactId]
    );
    await client.query(
      "DELETE FROM chat_lock_pins WHERE (owner_id=$1 AND contact_id=$2) OR (owner_id=$2 AND contact_id=$1)",
      [ownerId, contactId]
    );
  });
}

async function setChatPin(ownerId, contactId, salt, pinHash) {
  await transaction(async (client) => {
    await client.query(
      `INSERT INTO chat_lock_pins(owner_id,contact_id,salt,pin_hash)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(owner_id,contact_id)
       DO UPDATE SET salt=EXCLUDED.salt,pin_hash=EXCLUDED.pin_hash,pin_attempt_count=0,pin_locked_until=NULL`,
      [ownerId, contactId, salt, pinHash]
    );
    await client.query(
      "UPDATE user_contacts SET locked=1 WHERE owner_id=$1 AND contact_id=$2",
      [ownerId, contactId]
    );
  });
}

async function getChatPin(ownerId, contactId) {
  return queryOne(
    `SELECT p.salt,p.pin_hash,p.pin_attempt_count,p.pin_locked_until
       FROM chat_lock_pins p
       JOIN user_contacts c ON c.owner_id=p.owner_id AND c.contact_id=p.contact_id
      WHERE p.owner_id=$1 AND p.contact_id=$2 AND c.locked=1`,
    [ownerId, contactId]
  );
}

async function recordChatPinFailure(ownerId, contactId, now = Date.now()) {
  return queryOne(
    `UPDATE chat_lock_pins
        SET pin_attempt_count = CASE
              WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= $3 THEN 1
              ELSE pin_attempt_count + 1
            END,
            pin_locked_until = CASE
              WHEN (CASE
                WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= $3 THEN 1
                ELSE pin_attempt_count + 1
              END) >= 5 THEN $3 + 900000
              ELSE NULL
            END
      WHERE owner_id=$1 AND contact_id=$2
      RETURNING pin_attempt_count,pin_locked_until`,
    [ownerId, contactId, now]
  );
}

async function resetChatPinFailures(ownerId, contactId) {
  await query(
    "UPDATE chat_lock_pins SET pin_attempt_count=0,pin_locked_until=NULL WHERE owner_id=$1 AND contact_id=$2",
    [ownerId, contactId]
  );
}

module.exports = {
  listContacts,
  areContacts,
  isChatLocked,
  addContact,
  updateContact,
  removeContact,
  setChatPin,
  getChatPin,
  recordChatPinFailure,
  resetChatPinFailures
};
