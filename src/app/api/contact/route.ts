import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextResponse } from "next/server";
import {
  isGptAdsEventId,
  sendGptAdsConversion,
} from "@/lib/gptads-conversions";

import {
  checkRateLimit,
  clientIp,
  verifyFormToken,
  verifyTurnstile,
  type CheckResult,
} from "@/lib/anti-spam";
import {
  GPTADS_SERVICE,
  validateContactContent,
} from "@/lib/contact-validation";
import { assessLeadQuality, checkEmailRateLimit } from "@/lib/lead-quality";
import {
  sendInternalLeadNotification,
  triggerResendEvent,
  upsertResendContact,
} from "@/lib/resend";

interface ContactPayload {
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  service: string;
  message: string;
  newsletterOptIn?: boolean;
  gptAdsEventId?: string;
  gptAdsOppref?: string;
  // Anti-spam fields — never forwarded to Resend or any integration.
  turnstileToken?: string;
  formToken?: string;
  companyFax?: string;
  // GPT Ads form only: the raw fields its `message` is composed from.
  website?: string;
  budget?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidPayload(body: unknown): body is ContactPayload {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.firstName === "string" &&
    b.firstName.trim().length > 0 &&
    typeof b.lastName === "string" &&
    (b.lastName.trim().length > 0 ||
      b.service === "ChatGPT Ads consultation") &&
    typeof b.phone === "string" &&
    b.phone.trim().length > 0 &&
    typeof b.email === "string" &&
    EMAIL_PATTERN.test(b.email) &&
    typeof b.service === "string" &&
    typeof b.message === "string" &&
    (b.newsletterOptIn === undefined ||
      typeof b.newsletterOptIn === "boolean") &&
    (b.gptAdsEventId === undefined || isGptAdsEventId(b.gptAdsEventId)) &&
    (b.gptAdsOppref === undefined ||
      (typeof b.gptAdsOppref === "string" && b.gptAdsOppref.length <= 2048)) &&
    (b.website === undefined || typeof b.website === "string") &&
    (b.budget === undefined || typeof b.budget === "string")
  );
}

function reject(result: Extract<CheckResult, { ok: false }>) {
  return NextResponse.json(
    { error: result.error, code: result.code },
    {
      status: result.status,
      headers: result.status === 429 ? { "Retry-After": "60" } : undefined,
    }
  );
}

/**
 * Server-side only — RESEND_API_KEY is read from the Cloudflare Worker
 * environment (a secret, set via `wrangler secret put`) and never sent
 * to the client. This is the sole integration point with Resend; the
 * GHL embed no longer handles submissions on this site.
 */
export async function POST(request: Request) {
  const { env } = getCloudflareContext();
  const ip = clientIp(request);

  // ---- Anti-spam gate -------------------------------------------------
  // All five layers run here, BEFORE any Resend contact, notification
  // email, automation event or GPT Ads conversion below. A submission
  // that fails any layer returns early and triggers nothing downstream.

  // Layer 4: rate limit (3/min/IP) — checked before reading the body.
  const rateLimit = await checkRateLimit(env.CONTACT_RATE_LIMITER, ip);
  if (!rateLimit.ok) return reject(rateLimit);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400 }
    );
  }

  // Layer 2: honeypot. Bots get a normal-looking success response; the
  // submission is silently discarded.
  if (
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>).companyFax === "string" &&
    ((body as Record<string, unknown>).companyFax as string).trim() !== ""
  ) {
    console.warn("Anti-spam: honeypot filled — submission discarded.");
    return NextResponse.json({ ok: true });
  }

  if (!isValidPayload(body)) {
    return NextResponse.json(
      { error: "Please fill in all required fields with valid values." },
      { status: 400 }
    );
  }

  // Layer 3: minimum time since the form loaded, from a server-signed token.
  const formToken = await verifyFormToken(
    env.FORM_TOKEN_SECRET,
    body.formToken
  );
  if (!formToken.ok) return reject(formToken);

  // Layer 5: content validation (meaningful message, no junk).
  const contentError = validateContactContent(body);
  if (contentError) {
    return NextResponse.json(
      { error: contentError, code: "invalid_content" },
      { status: 400 }
    );
  }

  // Layer 1: Cloudflare Turnstile, verified with Siteverify (last because
  // it's a network call).
  const turnstile = await verifyTurnstile({
    secret: env.TURNSTILE_SECRET_KEY,
    token: body.turnstileToken,
    ip,
    expectedHostname: new URL(request.url).hostname,
    allowTestKeys: env.TURNSTILE_ALLOW_TEST_KEYS === "true",
  });
  if (!turnstile.ok) return reject(turnstile);

  // Per-email rate limit: repeated submissions from one address, even
  // across different IPs.
  const emailLimit = await checkEmailRateLimit(
    env.CONTACT_EMAIL_RATE_LIMITER,
    body.email
  );
  if (!emailLimit.ok) return reject(emailLimit);

  // Lead quality: do the contact details look real? (src/lib/lead-quality.ts)
  // Clearly fake details are rejected; borderline ones are flagged
  // "Possibly Fake" and only reach the team's inbox (see below).
  const quality = await assessLeadQuality({
    firstName: body.firstName,
    lastName: body.lastName,
    phone: body.phone,
    email: body.email,
    message: body.message,
    isGptAds: body.service.trim() === GPTADS_SERVICE,
  });
  if (quality.kind === "reject") {
    console.warn(`Lead quality: rejected — ${quality.reason}.`);
    return reject(quality.result);
  }
  const possiblyFake = quality.kind === "flag";
  if (possiblyFake)
    console.warn(
      `Lead quality: flagged as Possibly Fake — ${quality.reasons.join("; ")}.`
    );
  // ---- End anti-spam gate ---------------------------------------------

  const apiKey = env.RESEND_API_KEY;
  const segmentId = env.RESEND_SEGMENT_ID;

  if (!apiKey || !segmentId) {
    console.error(
      "Resend is not configured: missing RESEND_API_KEY or RESEND_SEGMENT_ID."
    );
    return NextResponse.json(
      { error: "Something went wrong. Please try again later." },
      { status: 500 }
    );
  }

  try {
    const firstName = body.firstName.trim();
    const lastName = body.lastName.trim();
    const phone = body.phone.trim();
    const email = body.email.trim();
    const service = body.service.trim();
    const message = body.message.trim();
    const isGptAds = service === "ChatGPT Ads consultation";

    if (possiblyFake) {
      // Possibly Fake: notify the team for manual review ONLY. No Resend
      // contact or segment, no nurture/marketing events, no GPT Ads
      // conversion — and `track: false` stops the GPT Ads page's browser
      // pixel. The visitor still sees the normal success message.
      const leadName = [firstName, lastName].filter(Boolean).join(" ");
      await sendInternalLeadNotification({
        apiKey,
        firstName,
        lastName,
        phone,
        email,
        service,
        message,
        ...(isGptAds ? { recipients: ["shawn@envis8ge.com"] } : {}),
        subject: `[Possibly Fake] ${isGptAds ? "New ChatGPT Ads enquiry" : "New contact form lead"}: ${leadName}`,
        reviewNote: [
          "⚠ POSSIBLY FAKE — please review manually.",
          "This lead was NOT added to Resend and did NOT trigger any welcome, newsletter or ad-conversion events.",
          `Why it was flagged: ${quality.kind === "flag" ? quality.reasons.join("; ") : ""}.`,
          "If it is genuine, add the contact in Resend or reply to them directly.",
        ],
        // This email is the only record of the lead, so surface a
        // delivery failure to the visitor instead of losing it.
        requireDelivery: true,
      });
      return NextResponse.json({ ok: true, track: false });
    }

    await upsertResendContact({
      apiKey,
      segmentId,
      firstName,
      lastName,
      email,
    });

    // Best effort — the contact above is already saved, so a failure
    // here (logged inside sendInternalLeadNotification) must not turn
    // a successful submission into an error response.
    await sendInternalLeadNotification({
      apiKey,
      firstName,
      lastName,
      phone,
      email,
      service,
      message,
      ...(isGptAds
        ? {
            recipients: ["shawn@envis8ge.com"],
            subject: `New ChatGPT Ads enquiry: ${[firstName, lastName].filter(Boolean).join(" ")}`,
            requireDelivery: true,
          }
        : {}),
    });

    // Fire the two Resend custom events. Best effort — the contact is
    // already saved above, and a DISABLED automation ignores its
    // trigger event, so a failure here must not turn a successful
    // submission into an error response.
    //
    // 1 -> "Contact Form Welcome" automation -> instant welcome email.
    await triggerResendEvent({
      apiKey,
      event: "contact_form_submitted",
      email,
      payload: { first_name: firstName, service },
    });
    // 2 -> "Shared Newsletter" automation -> 4-day delay -> Newsletter
    //      #1 ... #30. Firing this on submission (rather than after the
    //      welcome) is fine: the newsletter automation's own first step
    //      is the 4-day delay.
    // Existing contact forms keep their current behaviour. The GPT Ads
    // form supplies consent through its visible submission notice.
    if (body.newsletterOptIn !== false) {
      await triggerResendEvent({
        apiKey,
        event: "shared_newsletter_entry",
        email,
      });
    }

    if (isGptAds && body.gptAdsEventId) {
      let isLandingPage = false;
      try {
        const referrer = new URL(request.headers.get("referer") || "");
        isLandingPage =
          referrer.pathname === "/GPTads" &&
          referrer.origin === new URL(request.url).origin;
      } catch {
        /* Other contact-form submissions are never measured. */
      }
      if (isLandingPage)
        await sendGptAdsConversion({
          apiKey: env.OPENAI_ADS_CAPI_KEY,
          eventId: body.gptAdsEventId,
          type: "lead_created",
          request,
          oppref: body.gptAdsOppref,
        });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Resend contact submission failed:", error);
    return NextResponse.json(
      {
        error: "Something went wrong sending your message. Please try again.",
      },
      { status: 502 }
    );
  }
}
