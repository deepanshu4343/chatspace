"use strict";

const { query, queryOne, queryMany } = require("../postgres");

async function findById(id) {
  return queryOne("SELECT * FROM users WHERE id = $1", [id]);
}

async function findByUsername(username) {
  return queryOne(
    "SELECT * FROM users WHERE LOWER(username) = LOWER($1)",
    [username]
  );
}

async function findByIdentifier(identifier, email, phone) {
  return queryOne(
    `SELECT *
       FROM users
      WHERE LOWER(username) = LOWER($1)
         OR LOWER(email) = LOWER($2)
         OR phone = $3
      LIMIT 1`,
    [identifier, email, phone || null]
  );
}

async function searchUsers(search, limit = 100) {
  const clean = typeof search === "string" ? search.trim().slice(0, 40) : "";
  if (clean) {
    // Treat user input literally: SQL LIKE wildcards must not turn a
    // username lookup into an unexpectedly broad directory listing.
    const escaped = clean.replace(/[\\%_]/g, "\\async function searchUsers(search, limit = 100) {
  if (search) {
    const rows = await queryMany(
      `SELECT id, username
         FROM users
        WHERE username ILIKE $1
        ORDER BY LOWER(username)
        LIMIT $2`,
      [`%${search}%`, limit]
    );
    return rows.map(row => ({ ...row, id: Number(row.id) }));
  }

  const rows = await queryMany(
    "SELECT id, username FROM users ORDER BY LOWER(username) LIMIT $1",
    [limit]
  );
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}");
    const rows = await queryMany(
      `SELECT id, username
         FROM users
        WHERE username ILIKE $1 ESCAPE E'\\\\'
        ORDER BY
          (LOWER(username) = LOWER($3)) DESC,
          (LOWER(username) LIKE LOWER($4) ESCAPE E'\\\\') DESC,
          LOWER(username)
        LIMIT $2`,
      [`%${escaped}%`, limit, clean, `${escaped}%`]
    );
    return rows.map(row => ({ ...row, id: Number(row.id) }));
  }

  const rows = await queryMany(
    "SELECT id, username FROM users ORDER BY LOWER(username) LIMIT $1",
    [limit]
  );
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

async function createUser({
  username,
  email,
  phone,
  passwordHash,
  emailVerified = false,
  verificationHash = null,
  verificationExpires = null,
  googleId = null
}) {
  return queryOne(
    `INSERT INTO users (
       username, email, phone, password_hash, email_verified,
       verification_hash, verification_expires, google_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, username, email, phone, email_verified, google_id`,
    [
      username,
      email || null,
      phone || null,
      passwordHash,
      emailVerified,
      verificationHash,
      verificationExpires,
      googleId
    ]
  );
}

async function updateUser(id, fields) {
  const allowed = new Set([
    "username", "email", "phone", "password_hash", "email_verified",
    "verification_hash", "verification_expires", "reset_hash",
    "reset_expires", "google_id", "recovery_email",
    "recovery_email_verified", "recovery_verification_hash",
    "recovery_verification_expires", "pending_email",
    "pending_email_hash", "pending_email_expires"
  ]);

  const entries = Object.entries(fields).filter(([key]) => allowed.has(key));
  if (!entries.length) return null;

  const assignments = entries.map(([key], index) => `${key} = $${index + 1}`);
  const values = entries.map(([, value]) => value);
  values.push(id);

  return queryOne(
    `UPDATE users SET ${assignments.join(", ")}
      WHERE id = $${values.length}
      RETURNING id, username`,
    values
  );
}

async function deleteUnverifiedUserById(id) {
  const result = await query(
    "DELETE FROM users WHERE id = $1 AND email_verified = FALSE",
    [id]
  );
  return result.rowCount;
}

module.exports = {
  findById,
  findByUsername,
  findByIdentifier,
  searchUsers,
  createUser,
  updateUser,
  deleteUnverifiedUserById
};
