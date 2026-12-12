"use strict";

const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required for the PostgreSQL database.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on("error", (error) => {
  console.error("PostgreSQL pool error:", error.message);
});

async function query(text, values = []) {
  return pool.query(text, values);
}

async function transaction(work) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("PostgreSQL rollback error:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function initializeDatabase() {
  await pool.query("SELECT 1");

  const migrationPath = path.join(__dirname, "migrations", "001_neon_schema.sql");
  const migrationSql = fs.readFileSync(migrationPath, "utf8");

  // Run the idempotent schema baseline in one transaction.
  await transaction(async (client) => {
    await client.query(migrationSql);
  });

  console.log("PostgreSQL connection and ChatSpace schema verified.");
}


async function queryOne(text, values = []) {
  const result = await query(text, values);
  return result.rows[0] || null;
}

async function queryMany(text, values = []) {
  const result = await query(text, values);
  return result.rows;
}

async function execute(text, values = []) {
  const result = await query(text, values);
  return {
    rowCount: result.rowCount,
    rows: result.rows
  };
}

module.exports = {
  pool,
  query,
  queryOne,
  queryMany,
  execute,
  transaction,
  initializeDatabase
};
