import assert from "node:assert/strict";
import {
  extractOtpAndLinks,
  createInbox,
  readInbox,
  telegraphCreateAccount,
} from "./email_rail.mjs";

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

// 2. Live integration tests across all 4 verified providers + auto
for (const provider of ["auto", "tempmail_io", "guerrillamail", "maildrop", "inboxkitten"]) {
  const session = await createInbox(provider);
  assert.ok(session.email.includes("@"), `Expected valid email for ${provider}`);
  const msgs = await readInbox(session);
  assert.ok(Array.isArray(msgs), `Expected array of messages for ${provider}`);
  console.log(`PASS: live ${provider} -> ${session.email} (${msgs.length} msgs)`);
}

// 3. Live integration test for Telegra.ph publishing rail
{
  const acct = await telegraphCreateAccount("cyra_test", "Cyra Test");
  assert.ok(acct.access_token, "Expected telegraph access_token");
  console.log(`PASS: live telegraph -> short_name=${acct.short_name}`);
}

console.log("ALL TESTS PASSED");
