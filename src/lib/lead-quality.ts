// Lead-quality checks for /api/contact (server-only).
//
// These run inside the anti-spam gate, after the bot checks in
// anti-spam.ts, and BEFORE any Resend or OpenAI call. They answer a
// different question from the bot checks: "do these contact details look
// real?". Every submission gets one of three verdicts:
//
//   ok     — processed exactly as before.
//   reject — clearly fake (the email domain can't receive mail, a
//            placeholder/disposable domain, a placeholder phone number).
//            The visitor sees a specific error and can correct it.
//   flag   — borderline ("Possibly Fake"). The visitor sees the normal
//            success message, the team gets the internal notification
//            marked for manual review, and NOTHING else happens: no Resend
//            contact, no nurture/marketing events, no ad conversion.
//
// Anything uncertain is flagged rather than rejected, and infrastructure
// failures (e.g. a DNS lookup timing out) never block or flag a lead.

import {
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js/max";
import { DISPOSABLE_EMAIL_DOMAINS_LIST } from "./disposable-email-domains";
import type { CheckResult } from "./anti-spam";

/* ------------------------------------------------------------------ */
/* Email                                                               */
/* ------------------------------------------------------------------ */

let disposableDomains: Set<string> | undefined;
function isDisposableDomain(domain: string): boolean {
  disposableDomains ??= new Set(DISPOSABLE_EMAIL_DOMAINS_LIST.split("\n"));
  // Also match subdomains of a disposable domain (x.mailinator.com).
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++)
    if (disposableDomains.has(labels.slice(i).join("."))) return true;
  return false;
}

// Reserved / non-routable TLDs (RFC 2606, RFC 6761, common internal ones).
const RESERVED_TLDS = new Set([
  "test",
  "invalid",
  "example",
  "localhost",
  "local",
  "internal",
  "lan",
  "localdomain",
]);
// Domains people type as placeholders. Kept deliberately short: only
// names no genuine enquirer would have a mailbox at.
const PLACEHOLDER_DOMAINS = new Set([
  "example.com",
  "example.net",
  "example.org",
  "example.edu",
  "test.com",
  "testing.com",
  "fake.com",
  "fakeemail.com",
  "fakemail.com",
  "noemail.com",
  "nomail.com",
  "sample.com",
]);

// Large mailbox providers: known to receive mail, so skip the DNS lookup.
const KNOWN_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.com.sg",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "aol.com",
  "qq.com",
  "163.com",
  "126.com",
  "singnet.com.sg",
  "starhub.net.sg",
  "pacific.net.sg",
]);

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const raw = email.slice(at + 1).trim().replace(/\.$/, "");
  try {
    // Normalises case and converts internationalised domains to punycode.
    const host = new URL(`http://${raw}`).hostname;
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

type DomainMailStatus = "ok" | "no_domain" | "no_mail" | "a_only" | "unknown";

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DNS_TIMEOUT_MS = 3_000;
const DNS = { A: 1, MX: 15, AAAA: 28 } as const;

interface DohAnswer {
  type: number;
  data: string;
}
async function dohQuery(
  name: string,
  type: keyof typeof DNS,
  signal: AbortSignal
): Promise<{ status: number; answers: DohAnswer[] }> {
  const response = await fetch(
    `${DOH_URL}?name=${encodeURIComponent(name)}&type=${type}`,
    { headers: { accept: "application/dns-json" }, signal }
  );
  if (!response.ok) throw new Error(`DNS-over-HTTPS HTTP ${response.status}`);
  const json = (await response.json()) as {
    Status: number;
    Answer?: DohAnswer[];
  };
  return {
    status: json.Status,
    answers: (json.Answer ?? []).filter((a) => a.type === DNS[type]),
  };
}

/**
 * Can this domain receive email? Uses Cloudflare's public resolver over
 * HTTPS (no account, key or binding needed). Lookup failures return
 * "unknown", which the caller treats as acceptable.
 */
async function checkDomainMail(domain: string): Promise<DomainMailStatus> {
  if (KNOWN_MAIL_DOMAINS.has(domain)) return "ok";
  try {
    const signal = AbortSignal.timeout(DNS_TIMEOUT_MS);
    const [mx, a, aaaa] = await Promise.all([
      dohQuery(domain, "MX", signal),
      dohQuery(domain, "A", signal),
      dohQuery(domain, "AAAA", signal),
    ]);
    if (mx.status === 3) return "no_domain"; // NXDOMAIN
    if (mx.status !== 0) return "unknown"; // SERVFAIL etc.
    if (mx.answers.length > 0) {
      // RFC 7505 "null MX" (0 .) = this domain explicitly accepts no mail.
      const nullMx = mx.answers.every((ans) =>
        /^\d+\s+\.?$/.test(ans.data.trim())
      );
      return nullMx ? "no_mail" : "ok";
    }
    // No MX: mail could still go to the A/AAAA host (RFC 5321 implicit
    // MX), but real mail domains almost always publish MX records.
    return a.answers.length > 0 || aaaa.answers.length > 0
      ? "a_only"
      : "no_mail";
  } catch (error) {
    console.warn("Lead quality: email domain lookup failed —", String(error));
    return "unknown";
  }
}

// Whole local parts that are placeholders (compared case-insensitively,
// ignoring dots/dashes/underscores and trailing digits).
const PLACEHOLDER_LOCAL_PARTS = new Set([
  "test",
  "testing",
  "tester",
  "asdf",
  "asdfgh",
  "qwerty",
  "abc",
  "abcd",
  "abcde",
  "xyz",
  "xxx",
  "aaa",
  "fake",
  "fakeemail",
  "spam",
  "none",
  "noemail",
  "nomail",
  "null",
  "sample",
  "dummy",
  "foo",
  "bar",
  "foobar",
]);

/* ------------------------------------------------------------------ */
/* Phone                                                               */
/* ------------------------------------------------------------------ */

type PhoneStatus = "valid" | "fake" | "unverified";

function isPlaceholderDigits(digits: string): boolean {
  if (/^(\d)\1+$/.test(digits)) return true; // 00000000, 99999999
  // Strictly ascending/descending runs typed as placeholders: 12345678,
  // 0123456789, 98765432. Only runs starting at 0/1 (up) or 9/8 (down),
  // so a real number such as 6789 0123 is not caught.
  let up = digits[0] === "0" || digits[0] === "1";
  let down = digits[0] === "9" || digits[0] === "8";
  for (let i = 1; i < digits.length; i++) {
    const prev = Number(digits[i - 1]);
    const cur = Number(digits[i]);
    if (cur !== (prev + 1) % 10) up = false;
    if (cur !== (prev + 9) % 10) down = false;
  }
  return up || down;
}

/**
 * Validates with libphonenumber-js (full metadata). Singapore is the
 * default region; any number in international format (+CC ...) is
 * validated for its own country. Numbers that fail every interpretation
 * are "unverified" (flagged for review), never rejected — only obvious
 * placeholder digit patterns are rejected.
 */
function assessPhone(raw: string): PhoneStatus {
  // Drop an extension and free-text notes: "6123 4567 ext 12",
  // "9123 4567 (mobile)", "HP: 9123 4567", "WhatsApp +65 ...".
  const cleaned = raw
    .replace(/\s*(?:ext\.?|extension|x|#)\s*\d{1,6}\s*$/i, "")
    .replace(/[^\d+]+/g, " ")
    .trim();
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length < 6) return "unverified";

  // Placeholder check on the national part too ("+65 1234 5678").
  const national = digits.startsWith("65") && digits.length === 10
    ? digits.slice(2)
    : digits;
  if (isPlaceholderDigits(digits) || isPlaceholderDigits(national))
    return "fake";

  const valid = (text: string, region?: CountryCode) =>
    parsePhoneNumberFromString(text, region)?.isValid() === true;

  if (cleaned.startsWith("+")) return valid(cleaned) ? "valid" : "unverified";
  if (valid(cleaned, "SG")) return "valid";
  // Country code typed without "+": 6591234567, 60123456789, 6281234567890.
  if (digits.length >= 9 && valid(`+${digits}`)) return "valid";
  // National formats of other countries. A leading 0 (trunk prefix) can't
  // be Singaporean, so it signals a foreign number typed locally.
  const regions: CountryCode[] = digits.startsWith("0")
    ? ["MY", "ID", "PH", "TH", "VN", "IN", "AU", "GB", "HK", "CN", "JP", "KR"]
    : digits.length === 10
      ? ["US", "IN"]
      : digits.length === 11 && digits.startsWith("1")
        ? ["CN"]
        : [];
  return regions.some((r) => valid(cleaned, r)) ? "valid" : "unverified";
}

/* ------------------------------------------------------------------ */
/* Names and message (flag only)                                       */
/* ------------------------------------------------------------------ */

const PLACEHOLDER_NAMES = new Set([
  "test",
  "testing",
  "tester",
  "asdf",
  "qwerty",
  "abc",
  "abcd",
  "xyz",
  "xxx",
  "aaa",
  "fake",
  "spam",
  "sample",
  "dummy",
  "foo",
  "bar",
  "foobar",
  "null",
  "none",
]);
// Seven+ consonants in a row: keyboard mashing. (Six occur in genuine
// names and handles: "Hirschfeld" has five, "jdschmidt" has six.)
const CONSONANT_RUN = /[bcdfghjklmnpqrstvwxz]{7,}/i;
const KEYBOARD_ROW =
  /qwert|werty|asdfg|sdfgh|dfghj|fghjk|ghjkl|zxcvb|xcvbn|cvbnm/i;

function nameConcern(raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (/\d/.test(name)) return "contains digits";
  const compact = name.toLowerCase().replace(/[\s.'-]+/g, "");
  if (PLACEHOLDER_NAMES.has(compact)) return "placeholder name";
  if (/(\p{L})\1{2,}/u.test(name)) return "repeated letters";
  if (CONSONANT_RUN.test(name) || KEYBOARD_ROW.test(compact))
    return "looks like keyboard mashing";
  return null;
}

const PLACEHOLDER_WORDS = new Set([
  "test",
  "testing",
  "tester",
  "asdf",
  "qwerty",
  "lorem",
  "ipsum",
  "dolor",
  "dummy",
  "sample",
  "fake",
  "spam",
  "foo",
  "bar",
  "blah",
  "abc",
  "xyz",
]);
// Phrases that mark a test submission rather than an enquiry.
const TEST_PHRASE =
  /\b(?:this is (?:just |only )?a test|just testing|test(?:ing)? (?:the |this |your |our )?(?:contact |enquiry |inquiry )?form|test(?:ing)?\b[^.!?\n]{0,40}\b(?:please )?ignore)\b/i;

function messageConcern(message: string): string | null {
  if (TEST_PHRASE.test(message)) return "message looks like a test submission";
  const words = message.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length === 0) return null;
  const placeholder = words.filter((w) => PLACEHOLDER_WORDS.has(w)).length;
  return placeholder / words.length >= 0.5
    ? "message is mostly test/placeholder words"
    : null;
}

/* ------------------------------------------------------------------ */
/* Verdict                                                             */
/* ------------------------------------------------------------------ */

export type LeadQuality =
  | { kind: "ok" }
  | { kind: "flag"; reasons: string[] }
  | { kind: "reject"; result: CheckResult & { ok: false }; reason: string };

export interface LeadQualityInput {
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  message: string;
  isGptAds: boolean;
}

const reject = (
  code: string,
  error: string,
  reason: string
): LeadQuality => ({
  kind: "reject",
  reason,
  result: { ok: false, status: 400, code, error },
});

export async function assessLeadQuality(
  input: LeadQualityInput
): Promise<LeadQuality> {
  const email = input.email.trim();
  const domain = emailDomain(email);
  if (!domain)
    return reject(
      "invalid_email",
      "Please check your email address.",
      "email has no valid domain"
    );

  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  if (RESERVED_TLDS.has(tld) || PLACEHOLDER_DOMAINS.has(domain))
    return reject(
      "invalid_email",
      "Please enter your real email address so we can reply to you.",
      `placeholder email domain (${domain})`
    );
  if (isDisposableDomain(domain))
    return reject(
      "disposable_email",
      "Please use a permanent email address — temporary or disposable inboxes aren't accepted.",
      `disposable email domain (${domain})`
    );

  const phone = assessPhone(input.phone);
  if (phone === "fake")
    return reject(
      "invalid_phone",
      "Please enter a valid phone number so we can reach you.",
      "placeholder phone number"
    );

  const mail = await checkDomainMail(domain);
  if (mail === "no_domain" || mail === "no_mail")
    return reject(
      "invalid_email",
      "We couldn't verify this email address. Please check the spelling, especially the part after the @.",
      `email domain ${mail === "no_domain" ? "does not exist" : "cannot receive email"} (${domain})`
    );

  // Borderline signals: flag for manual review, don't reject.
  const reasons: string[] = [];
  if (mail === "a_only")
    reasons.push(`email domain ${domain} has no mail server (MX) record`);
  if (phone === "unverified")
    reasons.push("phone number could not be validated");

  const local = email
    .slice(0, email.lastIndexOf("@"))
    .toLowerCase()
    .replace(/\+.*$/, "");
  const localCore = local.replace(/[._-]+/g, "").replace(/\d+$/, "");
  if (PLACEHOLDER_LOCAL_PARTS.has(localCore))
    reasons.push("email address looks like a placeholder");
  else if (
    CONSONANT_RUN.test(localCore.replace(/\d/g, "")) ||
    KEYBOARD_ROW.test(localCore)
  )
    reasons.push("email address looks like keyboard mashing");

  const first = nameConcern(input.firstName);
  if (first) reasons.push(`first name ${first}`);
  const last = nameConcern(input.lastName);
  if (last) reasons.push(`last name ${last}`);

  // GPT Ads messages are composed from validated fields, not free text.
  if (!input.isGptAds) {
    const msg = messageConcern(input.message);
    if (msg) reasons.push(msg);
  }

  return reasons.length > 0 ? { kind: "flag", reasons } : { kind: "ok" };
}

/* ------------------------------------------------------------------ */
/* Per-email rate limit                                                */
/* ------------------------------------------------------------------ */

/** Lower-cases, drops "+tag", and ignores dots for Gmail addresses. */
export function normalizeEmailForLimit(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  let local = lower.slice(0, at).replace(/\+.*$/, "");
  const domain = lower.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com")
    local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The CONTACT_EMAIL_LIMITER Durable Object namespace binding (RPC). */
export interface EmailLimiterNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): {
    hit(): Promise<{ allowed: boolean; count: number; retryAt: number }>;
  };
}

const EMAIL_LIMITER_TIMEOUT_MS = 3_000;

/**
 * Strict per-email limit (3 accepted submissions per 10 minutes per
 * address, across IPs and locations), enforced by the ContactEmailLimiter
 * Durable Object — one instance per hashed address, so no email address
 * leaves this Worker.
 *
 *   binding missing      -> 503 (fail closed: a deployment/config error)
 *   object unreachable   -> allowed, error logged (fail open: Turnstile and
 *                           the IP limit still protect the form, and an
 *                           outage must not lose real leads)
 *   over the limit       -> 429 email_rate_limited
 */
export async function checkEmailRateLimit(
  limiter: EmailLimiterNamespace | undefined,
  email: string
): Promise<CheckResult> {
  if (
    !limiter ||
    typeof limiter.idFromName !== "function" ||
    typeof limiter.get !== "function"
  ) {
    console.error(
      "Anti-spam: CONTACT_EMAIL_LIMITER binding is not configured — rejecting submission (fail closed)."
    );
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error:
        "Our contact form is temporarily unavailable. Please try again shortly or email contact@envis8ge.com.",
    };
  }

  let result: { allowed: boolean; retryAt: number };
  try {
    const name = await sha256Hex(normalizeEmailForLimit(email));
    const stub = limiter.get(limiter.idFromName(name));
    let timer: ReturnType<typeof setTimeout> | undefined;
    result = await Promise.race([
      stub.hit(),
      new Promise<never>((_, rejectTimeout) => {
        timer = setTimeout(
          () => rejectTimeout(new Error("timed out")),
          EMAIL_LIMITER_TIMEOUT_MS
        );
      }),
    ]).finally(() => clearTimeout(timer));
  } catch (error) {
    console.error(
      "Anti-spam: per-email limiter unreachable — allowing submission:",
      String(error)
    );
    return { ok: true };
  }

  if (result.allowed) return { ok: true };
  console.warn("Anti-spam: per-email rate limit exceeded.");
  const minutes = Math.max(1, Math.ceil((result.retryAt - Date.now()) / 60_000));
  return {
    ok: false,
    status: 429,
    code: "email_rate_limited",
    error: `We've already received several messages from this email address. Please wait about ${minutes} minute${minutes === 1 ? "" : "s"} before sending another, or email contact@envis8ge.com.`,
  };
}
