#!/usr/bin/env node
/**
 * autonomy-rails: Zero-dependency programmable email, OTP extraction, and
 * zero-CAPTCHA publishing rails for autonomous agents.
 *
 * Verified live providers (no API key, no CAPTCHA):
 *   - tempmail_io   (rotating non-obvious domains, best vs disposable blocklists)
 *   - guerrillamail (instant session-based inbox + aliases)
 *   - maildrop      (deterministic <name>@maildrop.cc via GraphQL)
 *   - inboxkitten   (deterministic <name>@inboxkitten.com via REST)
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const USER_AGENT = "autonomy-rails/0.1 (+https://github.com/TheMoonlightLabs/autonomy-rails)";

export class SendGuard {
  constructor({ maxPerRun = 5, allowlistDomains = [], allowlistAddresses = [] } = {}) {
    this.maxPerRun = maxPerRun;
    this.allowlistDomains = allowlistDomains.map((d) => d.toLowerCase());
    this.allowlistAddresses = allowlistAddresses.map((a) => a.toLowerCase());
    this.sentCount = 0;
    this.seenKeys = new Set();
  }

  check({ to, idempotencyKey }) {
    const addr = String(to || "").trim().toLowerCase();
    if (!addr || !addr.includes("@")) {
      return { allowed: false, reason: "invalid_recipient" };
    }
    if (idempotencyKey && this.seenKeys.has(idempotencyKey)) {
      return { allowed: false, reason: "duplicate_idempotency_key" };
    }
    if (this.sentCount >= this.maxPerRun) {
      return { allowed: false, reason: `run_cap_exceeded:${this.maxPerRun}` };
    }
    if (this.allowlistDomains.length > 0 || this.allowlistAddresses.length > 0) {
      const domain = addr.split("@")[1];
      const okAddr = this.allowlistAddresses.includes(addr);
      const okDom = this.allowlistDomains.includes(domain);
      if (!okAddr && !okDom) {
        return { allowed: false, reason: `recipient_not_allowlisted:${domain}` };
      }
    }
    return { allowed: true, reason: "ok" };
  }

  record({ idempotencyKey } = {}) {
    this.sentCount += 1;
    if (idempotencyKey) this.seenKeys.add(idempotencyKey);
  }
}

export function extractOtpAndLinks(text = "") {
  const str = String(text || "");
  const links = [...new Set(str.match(/https?:\/\/[^\s<>"')]+/g) || [])];
  // Match 4-8 digit codes near verification keywords, or standalone 6-digit codes
  const keywordMatches = [
    ...str.matchAll(/(?:code|otp|pin|verify|verification|token|passcode)[^0-9]{0,24}(\b\d{4,8}\b)/gi),
  ].map((m) => m[1]);
  const sixDigitMatches = [...str.matchAll(/\b(\d{6})\b/g)].map((m) => m[1]);
  const otps = [...new Set([...keywordMatches, ...sixDigitMatches])];
  return { otps, links };
}

async function fetchJson(url, opts = {}) {
  const timeoutSec = Math.max(3, Math.ceil((opts.timeoutMs || 12000) / 1000));
  const args = [
    "-sS",
    "-L",
    "--max-time",
    String(timeoutSec),
    "-X",
    opts.method || "GET",
    "-H",
    `User-Agent: ${USER_AGENT}`,
    "-H",
    "Accept: application/json",
    "-w",
    "\n__HTTP_STATUS__:%{http_code}",
  ];
  for (const [k, v] of Object.entries(opts.headers || {})) {
    args.push("-H", `${k}: ${v}`);
  }
  if (opts.body !== undefined) {
    args.push("--data-raw", typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
  }
  args.push(url);

  let stdout = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      ({ stdout } = await execFileAsync("curl", args, { maxBuffer: 4 * 1024 * 1024 }));
      break;
    } catch (err) {
      if (attempt === 1) throw err;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  const marker = "\n__HTTP_STATUS__:";
  const idx = stdout.lastIndexOf(marker);
  const text = idx >= 0 ? stdout.slice(0, idx) : stdout;
  const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 200;

  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status} from ${url}: ${text.slice(0, 200)}`);
  }
  return data;
}

export async function createInbox(provider = "auto", customName = "") {
  const order =
    provider === "auto"
      ? ["guerrillamail", "maildrop", "inboxkitten", "tempmail_io"]
      : [provider];

  const errors = [];
  for (const p of order) {
    try {
      if (p === "tempmail_io") {
        const data = await fetchJson("https://api.internal.temp-mail.io/api/v3/email/new", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ min_name_length: 10, max_name_length: 10 }),
        });
        if (!data?.email) throw new Error("Missing email in temp-mail.io response");
        return { provider: "tempmail_io", email: data.email, token: data.token || "" };
      }

      if (p === "guerrillamail") {
        const data = await fetchJson("https://api.guerrillamail.com/ajax.php?f=get_email_address");
        if (!data?.email_addr || !data?.sid_token) {
          throw new Error("Missing email_addr/sid_token in GuerrillaMail response");
        }
        return {
          provider: "guerrillamail",
          email: data.email_addr,
          sid_token: data.sid_token,
          alias: data.alias || "",
        };
      }

      if (p === "maildrop") {
        const mailbox =
          (customName || `agent_${Math.random().toString(36).slice(2, 10)}`)
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, "");
        // Probe GraphQL to confirm availability
        await fetchJson("https://api.maildrop.cc/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query { inbox(mailbox:${JSON.stringify(mailbox)}) { id } }`,
          }),
        });
        return { provider: "maildrop", email: `${mailbox}@maildrop.cc`, mailbox };
      }

      if (p === "inboxkitten") {
        const recipient =
          (customName || `agent_${Math.random().toString(36).slice(2, 10)}`)
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, "");
        await fetchJson(
          `https://inboxkitten.com/api/v1/mail/list?recipient=${encodeURIComponent(recipient)}`
        );
        return { provider: "inboxkitten", email: `${recipient}@inboxkitten.com`, recipient };
      }

      if (p === "webhook_site") {
        const d = await fetchJson("https://webhook.site/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (!d?.uuid) throw new Error("Missing uuid in webhook.site response");
        return {
          provider: "webhook_site",
          email: `${d.uuid}@email.webhook.site`,
          webhook_url: `https://webhook.site/${d.uuid}`,
          uuid: d.uuid,
        };
      }

      throw new Error(`Unknown provider: ${p}`);
    } catch (err) {
      errors.push(`${p}: ${err.message}`);
    }
  }
  throw new Error(`All email providers failed: ${errors.join(" | ")}`);
}

export async function readInbox(session) {
  if (!session?.provider) throw new Error("session.provider is required");

  if (session.provider === "tempmail_io") {
    const msgs = await fetchJson(
      `https://api.internal.temp-mail.io/api/v3/email/${session.email}/messages`
    );
    return (Array.isArray(msgs) ? msgs : []).map((m) => {
      const text = m.body_text || m.body_html || "";
      return {
        id: String(m.id || ""),
        from: m.from || "",
        subject: m.subject || "",
        date: m.created_at || "",
        text,
        ...extractOtpAndLinks(`${m.subject || ""}\n${text}`),
      };
    });
  }

  if (session.provider === "guerrillamail") {
    const data = await fetchJson(
      `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(
        session.sid_token
      )}`
    );
    const list = Array.isArray(data?.list) ? data.list : [];
    const results = [];
    for (const item of list) {
      let body = item.mail_body || item.mail_excerpt || "";
      if (!item.mail_body && item.mail_id) {
        try {
          const full = await fetchJson(
            `https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(
              item.mail_id
            )}&sid_token=${encodeURIComponent(session.sid_token)}`
          );
          body = full?.mail_body || body;
        } catch {
          // keep excerpt
        }
      }
      results.push({
        id: String(item.mail_id || ""),
        from: item.mail_from || "",
        subject: item.mail_subject || "",
        date: item.mail_date || "",
        text: body,
        ...extractOtpAndLinks(`${item.mail_subject || ""}\n${body}`),
      });
    }
    return results;
  }

  if (session.provider === "maildrop") {
    const mailbox = session.mailbox || String(session.email || "").split("@")[0];
    const data = await fetchJson("https://api.maildrop.cc/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query { inbox(mailbox:${JSON.stringify(mailbox)}) { id headerfrom subject date } }`,
      }),
    });
    const list = data?.data?.inbox || [];
    const results = [];
    for (const item of list) {
      let body = "";
      try {
        const msgRes = await fetchJson("https://api.maildrop.cc/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query { message(mailbox:${JSON.stringify(mailbox)}, id:${JSON.stringify(
              item.id
            )}) { data html } }`,
          }),
        });
        body = msgRes?.data?.message?.data || msgRes?.data?.message?.html || "";
      } catch {
        // ignore body fetch error
      }
      results.push({
        id: String(item.id || ""),
        from: item.headerfrom || "",
        subject: item.subject || "",
        date: item.date || "",
        text: body,
        ...extractOtpAndLinks(`${item.subject || ""}\n${body}`),
      });
    }
    return results;
  }

  if (session.provider === "inboxkitten") {
    const recipient = session.recipient || String(session.email || "").split("@")[0];
    const list = await fetchJson(
      `https://inboxkitten.com/api/v1/mail/list?recipient=${encodeURIComponent(recipient)}`
    );
    return (Array.isArray(list) ? list : []).map((item) => {
      const subject = item.message?.headers?.subject || "";
      const from = item.message?.headers?.from || "";
      return {
        id: String(item.storage?.key || ""),
        from,
        subject,
        date: item.timestamp ? new Date(item.timestamp * 1000).toISOString() : "",
        text: subject,
        ...extractOtpAndLinks(subject),
      };
    });
  }

  if (session.provider === "webhook_site") {
    const uuid = session.uuid || String(session.email || "").split("@")[0];
    const d = await fetchJson(`https://webhook.site/token/${encodeURIComponent(uuid)}/requests`);
    const list = Array.isArray(d?.data) ? d.data : [];
    return list.map((item) => {
      const text = item.text_content || item.content || "";
      const subject = item.headers?.subject?.[0] || "";
      return {
        id: String(item.uuid || ""),
        from: item.headers?.from?.[0] || item.ip || "",
        subject,
        date: item.created_at || "",
        text,
        ...extractOtpAndLinks(`${subject}\n${text}`),
      };
    });
  }

  throw new Error(`Unsupported provider: ${session.provider}`);
}

export async function waitForOtp(
  session,
  { timeoutMs = 60000, pollIntervalMs = 4000, matchSubject = "", ignoreIds = [] } = {}
) {
  const deadline = Date.now() + timeoutMs;
  const ignored = new Set(ignoreIds.map(String));
  const re = matchSubject ? new RegExp(matchSubject, "i") : null;

  while (Date.now() < deadline) {
    const msgs = await readInbox(session);
    for (const m of msgs) {
      if (ignored.has(String(m.id))) continue;
      if (re && !re.test(m.subject)) continue;
      if (m.otps.length > 0 || m.links.length > 0 || !matchSubject) {
        return { found: true, message: m };
      }
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return { found: false, message: null };
}

export async function telegraphCreateAccount(shortName = "agent", authorName = "Autonomous Agent") {
  const url = `https://api.telegra.ph/createAccount?short_name=${encodeURIComponent(
    shortName
  )}&author_name=${encodeURIComponent(authorName)}`;
  const data = await fetchJson(url);
  if (!data?.ok) throw new Error(`Telegra.ph error: ${JSON.stringify(data)}`);
  return data.result;
}

export async function telegraphPublish(accessToken, title, paragraphs = [], authorName = "") {
  const content = (Array.isArray(paragraphs) ? paragraphs : [String(paragraphs)]).map((p) => ({
    tag: "p",
    children: [String(p)],
  }));
  const data = await fetchJson("https://api.telegra.ph/createPage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      access_token: accessToken,
      title,
      author_name: authorName,
      content,
      return_content: false,
    }),
  });
  if (!data?.ok) throw new Error(`Telegra.ph createPage error: ${JSON.stringify(data)}`);
  return data.result;
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === "create") {
      const provider = args[0] || "auto";
      const custom = args[1] || "";
      console.log(JSON.stringify(await createInbox(provider, custom), null, 2));
    } else if (cmd === "read") {
      const session = JSON.parse(args[0]);
      console.log(JSON.stringify(await readInbox(session), null, 2));
    } else if (cmd === "telegraph") {
      const acct = await telegraphCreateAccount(args[0] || "agent", args[1] || "Agent");
      console.log(JSON.stringify(acct, null, 2));
    } else {
      console.error("Usage: node email_rail.mjs <create [provider] [name] | read '<json>' | telegraph [short] [author]>");
      process.exit(1);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
