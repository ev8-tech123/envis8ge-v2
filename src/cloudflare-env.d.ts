// Bindings configured on the Worker at runtime.
interface CloudflareEnv {
  RESEND_API_KEY?: string;
  RESEND_SEGMENT_ID?: string;
  OPENAI_ADS_CAPI_KEY?: string;
  // Contact-form anti-spam (see src/lib/anti-spam.ts).
  TURNSTILE_SECRET_KEY?: string; // Worker secret
  FORM_TOKEN_SECRET?: string; // Worker secret
  TURNSTILE_ALLOW_TEST_KEYS?: string; // local .dev.vars only — never in production
  CONTACT_RATE_LIMITER?: import("./lib/anti-spam").RateLimiterBinding;
  CONTACT_EMAIL_LIMITER?: import("./lib/lead-quality").EmailLimiterNamespace;
}
