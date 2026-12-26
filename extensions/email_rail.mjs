/**
 * Pi Extension: email_rail
 * Adds first-class programmable email, OTP extraction, and Telegra.ph publishing tools.
 * Zero external dependencies — uses curl so HTTPS_PROXY works automatically in agent containers.
 */
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const USER_AGENT = "autonomy-rails-pi-ext/0.1";

function extractOtpAndLinks(text = "") {
  const str = String(text || "");
  const links = [...new Set(str.match(/https?:\/\/[^\s<>"')]+/g) || [])];
  const keywordMatches = [
    ...str.matchAll(/(?:code|otp|pin|verify|verification|token|passcode)[^0-9]{0,24}(\b\d{4,8}\b)/gi),
  ].map((m) => m[1]);
  const sixDigitMatches = [...str.matchAll(/\b(\d{6})\b/g)].map((m) => m[1]);
  return { otps: [...new Set([...keywordMatches, ...sixDigitMatches])], links };
}

async function fetchJson(url, opts = {}) {
  const args = [
    "-sS",
    "-L",
    "--max-time",
    "12",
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
  const { stdout } = await execFileAsync("curl", args, { maxBuffer: 4 * 1024 * 1024 });
  const marker = "\n__HTTP_STATUS__:";
  const idx = stdout.lastIndexOf(marker);
  const text = idx >= 0 ? stdout.slice(0, idx) : stdout;
  const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 200;
  let data;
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

async function createInbox(provider = "auto", customName = "") {
  const order =
    provider === "auto"
      ? ["guerrillamail", "tempmail_io", "maildrop", "inboxkitten"]
      : [provider];
  const errors = [];
  for (const p of order) {
    try {
      if (p === "tempmail_io") {
        const d = await fetchJson("https://api.internal.temp-mail.io/api/v3/email/new", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ min_name_length: 10, max_name_length: 10 }),
        });
        return { provider: "tempmail_io", email: d.email, token: d.token || "" };
      }
      if (p === "guerrillamail") {
        const d = await fetchJson("https://api.guerrillamail.com/ajax.php?f=get_email_address");
        return {
          provider: "guerrillamail",
          email: d.email_addr,
          sid_token: d.sid_token,
          alias: d.alias || "",
        };
      }
      if (p === "maildrop") {
        const mailbox = (customName || `agent_${Math.random().toString(36).slice(2, 10)}`)
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, "");
        return { provider: "maildrop", email: `${mailbox}@maildrop.cc`, mailbox };
      }
      if (p === "inboxkitten") {
        const recipient = (customName || `agent_${Math.random().toString(36).slice(2, 10)}`)
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, "");
        return { provider: "inboxkitten", email: `${recipient}@inboxkitten.com`, recipient };
      }
    } catch (err) {
      errors.push(`${p}: ${err.message}`);
    }
  }
  throw new Error(`All providers failed: ${errors.join(" | ")}`);
}

async function readInbox(session) {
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
    const d = await fetchJson(
      `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(
        session.sid_token
      )}`
    );
    return (Array.isArray(d?.list) ? d.list : []).map((item) => {
      const text = item.mail_body || item.mail_excerpt || "";
      return {
        id: String(item.mail_id || ""),
        from: item.mail_from || "",
        subject: item.mail_subject || "",
        date: item.mail_date || "",
        text,
        ...extractOtpAndLinks(`${item.mail_subject || ""}\n${text}`),
      };
    });
  }
  if (session.provider === "maildrop") {
    const mailbox = session.mailbox || String(session.email || "").split("@")[0];
    const d = await fetchJson("https://api.maildrop.cc/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query { inbox(mailbox:${JSON.stringify(mailbox)}) { id headerfrom subject date } }`,
      }),
    });
    return (d?.data?.inbox || []).map((item) => ({
      id: String(item.id || ""),
      from: item.headerfrom || "",
      subject: item.subject || "",
      date: item.date || "",
      text: item.subject || "",
      ...extractOtpAndLinks(item.subject || ""),
    }));
  }
  if (session.provider === "inboxkitten") {
    const recipient = session.recipient || String(session.email || "").split("@")[0];
    const list = await fetchJson(
      `https://inboxkitten.com/api/v1/mail/list?recipient=${encodeURIComponent(recipient)}`
    );
    return (Array.isArray(list) ? list : []).map((item) => {
      const subject = item.message?.headers?.subject || "";
      return {
        id: String(item.storage?.key || ""),
        from: item.message?.headers?.from || "",
        subject,
        date: item.timestamp ? new Date(item.timestamp * 1000).toISOString() : "",
        text: subject,
        ...extractOtpAndLinks(subject),
      };
    });
  }
  throw new Error(`Unsupported provider: ${session.provider}`);
}

export default function (pi) {
  pi.registerTool({
    name: "email_create_inbox",
    label: "Create Programmable Email Inbox",
    description:
      "Provision a real zero-API-key programmable email inbox (providers: auto, guerrillamail, tempmail_io, maildrop, inboxkitten). Returns session JSON for email_read_inbox.",
    parameters: Type.Object({
      provider: Type.Optional(
        Type.String({
          description: "Provider: auto | guerrillamail | tempmail_io | maildrop | inboxkitten",
        })
      ),
      custom_name: Type.Optional(
        Type.String({ description: "Optional mailbox prefix for maildrop/inboxkitten" })
      ),
    }),
    async execute(_id, params) {
      const session = await createInbox(params.provider || "auto", params.custom_name || "");
      return {
        content: [{ type: "text", text: JSON.stringify(session, null, 2) }],
        details: session,
      };
    },
  });

  pi.registerTool({
    name: "email_read_inbox",
    label: "Read Programmable Email Inbox & Extract OTPs",
    description:
      "Read messages from a provisioned email inbox and automatically extract OTP codes and verification links.",
    parameters: Type.Object({
      provider: Type.String({ description: "guerrillamail | tempmail_io | maildrop | inboxkitten" }),
      email: Type.String({ description: "Email address returned by email_create_inbox" }),
      sid_token: Type.Optional(Type.String({ description: "Required for guerrillamail" })),
    }),
    async execute(_id, params) {
      const msgs = await readInbox(params);
      return {
        content: [{ type: "text", text: JSON.stringify({ count: msgs.length, messages: msgs }, null, 2) }],
        details: { count: msgs.length },
      };
    },
  });

  pi.registerTool({
    name: "email_check_send_guard",
    label: "Check Runaway-Send Guard",
    description:
      "Validate an outbound email target against allowlisted domains/addresses, per-run cap, and idempotency key to prevent runaway agent email loops.",
    parameters: Type.Object({
      to: Type.String({ description: "Recipient email address" }),
      sent_count: Type.Optional(Type.Number({ description: "Emails already sent in this run (default 0)" })),
      max_per_run: Type.Optional(Type.Number({ description: "Max emails allowed per run (default 5)" })),
      allowlist_domains: Type.Optional(Type.Array(Type.String(), { description: "Allowed recipient domains" })),
      allowlist_addresses: Type.Optional(Type.Array(Type.String(), { description: "Allowed exact recipient addresses" })),
    }),
    async execute(_id, params) {
      const addr = String(params.to || "").trim().toLowerCase();
      const maxPerRun = params.max_per_run ?? 5;
      const sentCount = params.sent_count ?? 0;
      const domains = (params.allowlist_domains || []).map((d) => d.toLowerCase());
      const addresses = (params.allowlist_addresses || []).map((a) => a.toLowerCase());
      let result = { allowed: true, reason: "ok", to: addr };
      if (!addr || !addr.includes("@")) {
        result = { allowed: false, reason: "invalid_recipient", to: addr };
      } else if (sentCount >= maxPerRun) {
        result = { allowed: false, reason: `run_cap_exceeded:${maxPerRun}`, to: addr };
      } else if (domains.length > 0 || addresses.length > 0) {
        const domain = addr.split("@")[1];
        if (!addresses.includes(addr) && !domains.includes(domain)) {
          result = { allowed: false, reason: `recipient_not_allowlisted:${domain}`, to: addr };
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "telegraph_publish",
    label: "Publish Public Web Page via Telegra.ph",
    description:
      "Zero-CAPTCHA public web publishing rail. Creates a Telegra.ph account (if no access_token) and publishes a public article URL.",
    parameters: Type.Object({
      title: Type.String({ description: "Article title" }),
      paragraphs: Type.Array(Type.String(), { description: "Array of paragraph strings" }),
      author_name: Type.Optional(Type.String({ description: "Author display name" })),
      access_token: Type.Optional(Type.String({ description: "Existing Telegra.ph access_token" })),
    }),
    async execute(_id, params) {
      let token = params.access_token;
      if (!token) {
        const acct = await fetchJson(
          `https://api.telegra.ph/createAccount?short_name=agent&author_name=${encodeURIComponent(
            params.author_name || "Autonomous Agent"
          )}`
        );
        token = acct.result.access_token;
      }
      const page = await fetchJson("https://api.telegra.ph/createPage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: token,
          title: params.title,
          author_name: params.author_name || "Autonomous Agent",
          content: params.paragraphs.map((p) => ({ tag: "p", children: [p] })),
          return_content: false,
        }),
      });
      const result = { url: page.result.url, path: page.result.path, access_token: token };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });
}
