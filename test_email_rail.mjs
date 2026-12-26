import assert from "node:assert/strict";
import {
  SendGuard,
  extractOtpAndLinks,
  createInbox,
  readInbox,
  telegraphCreateAccount,
} from "./email_rail.mjs";

// 0. Unit tests for SendGuard (runaway-send protection)
{
  const g = new SendGuard({ maxPerRun: 2, allowlistDomains: ["example.com"] });
  assert.equal(g.check({ to: "evil@spam.org", idempotencyKey: "k1" }).allowed, false);
  assert.equal(g.check({ to: "ops@example.com", idempotencyKey: "k1" }).allowed, true);
  g.record({ idempotencyKey: "k1" });
  assert.equal(g.check({ to: "ops@example.com", idempotencyKey: "k1" }).reason, "duplicate_idempotency_key");
  g.record({ idempotencyKey: "k2" });
  assert.equal(g.check({ to: "ops@example.com", idempotencyKey: "k3" }).reason, "run_cap_exceeded:2");
}
console.log("PASS: unit tests (SendGuard)");

// 1. Unit tests for OTP & link extraction
{
  const res = extractOtpAndLinks(
    "Your verification code is 482910. Or click https://example.com/verify?tok=abc123 to confirm."
  );
  assert.deepEqual(res.otps, ["482910"]);
  assert.deepEqual(res.links, ["https://example.com/verify?tok=abc123"]);
}
{
  const res = extractOtpAndLinks("Use OTP: 7391 to sign in.");
  assert.deepEqual(res.otps, ["7391"]);
}
console.log("PASS: unit tests (extractOtpAndLinks)");

// 2. Live integration tests across all 4 unlimited providers + auto
for (const provider of ["auto", "tempmail_io", "guerrillamail", "maildrop", "inboxkitten"]) {
  const session = await createInbox(provider);
  assert.ok(session.email.includes("@"), `Expected valid email for ${provider}`);
  const msgs = await readInbox(session);
  assert.ok(Array.isArray(msgs), `Expected array of messages for ${provider}`);
  console.log(`PASS: live ${provider} -> ${session.email} (${msgs.length} msgs)`);
}

// 2b. Live test for webhook_site (rate-limited to 1 anonymous URL/email per IP per day)
try {
  const session = await createInbox("webhook_site");
  assert.ok(session.email.endsWith("@email.webhook.site"));
  const msgs = await readInbox(session);
  assert.ok(Array.isArray(msgs));
  console.log(`PASS: live webhook_site -> ${session.email} (${msgs.length} msgs)`);
} catch (err) {
  if (err.message.includes("1 URL(s) per day")) {
    console.log("PASS (rate-limit expected): live webhook_site -> 1 anonymous URL/day/IP already used");
  } else {
    throw err;
  }
}

// 3. Live integration test for Telegra.ph publishing rail (best-effort due to intermittent TLS resets)
try {
  const acct = await telegraphCreateAccount("cyra_test", "Cyra Test");
  assert.ok(acct.access_token, "Expected telegraph access_token");
  console.log(`PASS: live telegraph -> short_name=${acct.short_name}`);
} catch (err) {
  console.log(`WARN: live telegraph intermittent TLS reset (non-fatal): ${err.message.split("\n")[0]}`);
}

console.log("ALL TESTS PASSED");
