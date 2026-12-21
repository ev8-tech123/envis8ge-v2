/**
 * Server-side anti-spam checks for /api/contact. Every check here runs
 * BEFORE any Resend call, notification email, automation event or GPT
 * Ads conversion (see src/app/api/contact/route.ts).
 *
 * Secrets (TURNSTILE_SECRET_KEY, FORM_TOKEN_SECRET) are Cloudflare Worker
 * secrets — never committed, never sent to the browser.
 */

/** Minimum time between the form loading and being submitted. */
export const MIN_SUBMIT_MS = 3_000;
/** A form-session token older than this must be refreshed. */
export const MAX_FORM_AGE_MS = 2 * 60 * 60 * 1000;

export const TURNSTILE_ACTION = "contact";
const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Cloudflare Workers Rate Limiting binding (wrangler.jsonc `ratelimits`). */
export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export type CheckResult =
  { ok: true } | { ok: false; status: number; code: string; error: string };

const GENERIC_UNAVAILABLE =
  "Our contact form is temporarily unavailable. Please try again shortly or email contact@envis8ge.com.";

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

/**
 * Layer 4 — 3 submissions per minute per IP. Fails CLOSED (503) if the
 * binding is missing, so a misconfigured deploy can't silently drop the
 * limit.
 */
export async function checkRateLimit(
  limiter: RateLimiterBinding | undefined,
  ip: string
): Promise<CheckResult> {
  if (!limiter || typeof limiter.limit !== "function") {
    console.error(
      "Anti-spam: CONTACT_RATE_LIMITER binding is not configured — rejecting submission (fail closed)."
    );
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error: GENERIC_UNAVAILABLE,
    };
  }
  try {
    const { success } = await limiter.limit({ key: `contact:${ip}` });
    if (success) return { ok: true };
  } catch (error) {
    console.error("Anti-spam: rate limiter call failed:", error);
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error: GENERIC_UNAVAILABLE,
    };
  }
  console.warn("Anti-spam: rate limit exceeded.");
  return {
    ok: false,
    status: 429,
    code: "rate_limited",
    error:
      "You've sent several messages in a short time. Please wait a minute and try again.",
  };
}

/* ------------------------------------------------------------------ */
/* Layer 3 — server-signed form-session token (minimum submit time)    */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();

function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of array) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/**
 * Issues `v1.<issuedAtMs>.<nonce>.<hmac>`. The timestamp is the SERVER's
 * clock and is covered by an HMAC the browser can't compute, so it can't
 * be backdated to skip the minimum-time check.
 */
export async function createFormToken(
  secret: string,
  now = Date.now()
): Promise<string> {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  const payload = `v1.${now}.${nonce}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    encoder.encode(payload)
  );
  return `${payload}.${toBase64Url(signature)}`;
}

export async function verifyFormToken(
  secret: string | undefined,
  token: unknown,
  now = Date.now()
): Promise<CheckResult> {
  if (!secret) {
    console.error(
      "Anti-spam: FORM_TOKEN_SECRET is not configured — rejecting submission."
    );
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error: GENERIC_UNAVAILABLE,
    };
  }
  const invalid: CheckResult = {
    ok: false,
    status: 400,
    code: "form_session_invalid",
    error:
      "Your form session has expired. Please refresh the page and try again.",
  };
  if (typeof token !== "string" || token.length > 200) return invalid;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return invalid;
  const [version, issuedAtRaw, nonce, signatureRaw] = parts;
  if (!/^\d{13}$/.test(issuedAtRaw)) return invalid;
  const signature = fromBase64Url(signatureRaw);
  if (!signature) return invalid;

  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signature,
    encoder.encode(`${version}.${issuedAtRaw}.${nonce}`)
  );
  if (!valid) return invalid;

  const age = now - Number(issuedAtRaw);
  if (age < 0 || age > MAX_FORM_AGE_MS)
    return { ...invalid, code: "form_session_expired" };
  if (age < MIN_SUBMIT_MS)
    return {
      ok: false,
      status: 400,
      code: "too_fast",
      error:
        "That was a little quick — please wait a few seconds and submit again.",
    };
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Layer 1 — Cloudflare Turnstile (Siteverify)                          */
/* ------------------------------------------------------------------ */

interface SiteverifyResponse {
  success: boolean;
  hostname?: string;
  action?: string;
  "error-codes"?: string[];
  metadata?: { result_with_testing_key?: boolean };
}

export async function verifyTurnstile({
  secret,
  token,
  ip,
  expectedHostname,
  allowTestKeys,
}: {
  secret: string | undefined;
  token: unknown;
  ip: string;
  expectedHostname: string;
  allowTestKeys: boolean;
}): Promise<CheckResult> {
  if (!secret) {
    console.error(
      "Anti-spam: TURNSTILE_SECRET_KEY is not configured — rejecting submission."
    );
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error: GENERIC_UNAVAILABLE,
    };
  }
  const failed: CheckResult = {
    ok: false,
    status: 400,
    code: "turnstile_failed",
    error:
      "We couldn't verify that you're human. Please complete the verification and try again.",
  };
  // Turnstile tokens are at most 2048 characters.
  if (typeof token !== "string" || !token || token.length > 2048) return failed;

  let result: SiteverifyResponse;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    if (ip !== "unknown") form.append("remoteip", ip);
    form.append("idempotency_key", crypto.randomUUID());
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(8_000),
    });
    result = (await response.json()) as SiteverifyResponse;
  } catch (error) {
    console.error("Anti-spam: Turnstile Siteverify request failed:", error);
    return {
      ok: false,
      status: 503,
      code: "unavailable",
      error: GENERIC_UNAVAILABLE,
    };
  }

  if (!result.success) {
    console.warn(
      `Anti-spam: Turnstile rejected token (${(result["error-codes"] ?? []).join(",")}).`
    );
    return failed;
  }

  if (result.metadata?.result_with_testing_key) {
    // Cloudflare's dummy test keys return hostname "example.com" and no
    // action. Accept them ONLY where explicitly allowed (local .dev.vars);
    // if test keys ever reach production, submissions are blocked.
    if (allowTestKeys) return { ok: true };
    console.error(
      "Anti-spam: Turnstile test key used but TURNSTILE_ALLOW_TEST_KEYS is not enabled — rejecting."
    );
    return failed;
  }

  if (
    result.hostname !== expectedHostname ||
    result.action !== TURNSTILE_ACTION
  ) {
    console.warn(
      `Anti-spam: Turnstile hostname/action mismatch (${result.hostname}/${result.action}).`
    );
    return failed;
  }
  return { ok: true };
}
