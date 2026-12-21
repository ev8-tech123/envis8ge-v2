import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextResponse } from "next/server";

import { createFormToken } from "@/lib/anti-spam";

// Every response must carry a fresh server timestamp — never cache it.
export const dynamic = "force-dynamic";

/**
 * Issues a server-signed form-session token when a contact form loads.
 * /api/contact rejects a submission whose token is less than 3 seconds
 * old (or forged/expired). The timestamp inside is the server's clock,
 * HMAC-signed with FORM_TOKEN_SECRET, so the browser can't alter it.
 */
export async function GET() {
  const { env } = getCloudflareContext();
  const noStore = { "Cache-Control": "no-store" };
  if (!env.FORM_TOKEN_SECRET) {
    console.error("Anti-spam: FORM_TOKEN_SECRET is not configured.");
    return NextResponse.json(
      { error: "Temporarily unavailable." },
      { status: 503, headers: noStore }
    );
  }
  return NextResponse.json(
    { token: await createFormToken(env.FORM_TOKEN_SECRET) },
    { headers: noStore }
  );
}
