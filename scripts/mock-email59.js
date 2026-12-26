"use strict";

// Test-only Email59 verification API stub. Loaded only by the disposable
// PostgreSQL integration-test child process via NODE_OPTIONS.
const originalFetch = global.fetch;
const verifications = new Map();
let startSequence = 0;

global.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url === "https://email59.com/v1/verify/start") {
    const body = JSON.parse(init.body || "{}");
    const id = "ci-verification-" + body.to + "-" + (++startSequence);
    verifications.set(id, { code: "123456", used: false });
    return new Response(JSON.stringify({
      id,
      to: body.to,
      status: "pending",
      expires_in_seconds: 600
    }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  if (url === "https://email59.com/v1/verify/check") {
    const body = JSON.parse(init.body || "{}");
    const record = verifications.get(body.id);
    const valid = Boolean(record && !record.used && body.code === record.code);
    if (valid) record.used = true;
    return new Response(JSON.stringify({ valid, status: valid ? "approved" : "wrong_code" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }
  return originalFetch(input, init);
};
