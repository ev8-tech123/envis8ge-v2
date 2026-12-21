import { serviceOptions } from "@/app/contact-us/_data/form-options";

/**
 * Content validation for /api/contact submissions (anti-spam layer 5).
 *
 * Pure functions with no server-only dependencies, so the same rules run
 * in the browser (for instant feedback) and on the server (the check that
 * actually counts — the client copy can be bypassed).
 *
 * Deliberately conservative: it rejects obvious junk (keyboard mashing,
 * a single character repeated, HTML/BBCode link spam, link-stuffed
 * messages) without trying to judge wording. Non-Latin scripts such as
 * Chinese are fully allowed.
 */

export const GPTADS_SERVICE = "ChatGPT Ads consultation";

export const GPTADS_BUDGET_OPTIONS = [
  "Below S$1,000",
  "S$1,000–S$3,000",
  "S$3,000–S$5,000",
  "Above S$5,000",
  "I’d like your recommendation",
] as const;

export const MESSAGE_MIN_LENGTH = 15;
export const MESSAGE_MAX_LENGTH = 5000;
const NAME_MAX_LENGTH = 80;
const PHONE_MAX_LENGTH = 40;
const EMAIL_MAX_LENGTH = 254;
const WEBSITE_MAX_LENGTH = 500;
const MAX_LINKS = 2;

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HTML_TAG = /<\s*\/?\s*[a-z!][^>]*>/i;
const BBCODE_LINK = /\[\s*\/?\s*(url|link|img)\b/i;
const LINK = /\b(?:https?:\/\/|www\.)\S+/gi;
const ANY_LINK =
  /\b(?:https?:\/\/|www\.)|\.(?:com|net|org|io|ru|xyz|top|info|biz)\b/i;
const LETTER = /\p{L}/gu;
// Six or more consonants in a row never occur in normal English/Malay
// words ("strengths" has five) but are typical of keyboard mashing.
const CONSONANT_RUN = /[bcdfghjklmnpqrstvwxz]{6,}/i;
const KEYBOARD_ROW =
  /qwert|werty|asdfg|sdfgh|dfghj|fghjk|ghjkl|zxcvb|xcvbn|cvbnm/i;

export function countLinks(text: string): number {
  return text.match(LINK)?.length ?? 0;
}

/**
 * Returns an error message for a junk/unacceptable message, or null if
 * the message looks like a genuine enquiry.
 */
export function validateMessage(raw: string): string | null {
  const message = raw.trim();
  if (!message) return "Please tell us a bit about what you need.";
  if (message.length > MESSAGE_MAX_LENGTH)
    return `Please keep your message under ${MESSAGE_MAX_LENGTH} characters.`;
  if (message.length < MESSAGE_MIN_LENGTH)
    return `Please add a little more detail (at least ${MESSAGE_MIN_LENGTH} characters).`;
  if (HTML_TAG.test(message) || BBCODE_LINK.test(message))
    return "Please remove HTML or formatting code from your message.";
  if (countLinks(message) > MAX_LINKS)
    return `Please include no more than ${MAX_LINKS} links in your message.`;

  // A character repeated 3+ times in a row is collapsed before measuring,
  // so "aaaaaaaaaaaaaaaa" or "!!!!!!!!!!!!!!!" can't satisfy the minimum
  // length, while "Hello..... please call me" still passes.
  const collapsed = message.replace(/([\s\S])\1{2,}/gu, "$1");
  if (collapsed.replace(/\s/g, "").length < 10)
    return "Please add a little more detail about your enquiry.";

  const nonSpace = message.replace(/\s/g, "");
  const letters = nonSpace.match(LETTER) ?? [];
  if (letters.length < nonSpace.length * 0.4)
    return "Please describe your enquiry in words.";
  // "测试测试测试测试" or "abababababababab": too few distinct letters.
  if (new Set(letters.map((l) => l.toLowerCase())).size < 4)
    return "Please describe your enquiry in words.";

  // Keyboard-mash checks only apply to Latin-script text.
  const latinWords = message.match(/[a-z]+/gi) ?? [];
  if (latinWords.length > 0) {
    const mashed = latinWords.filter(
      (w) => CONSONANT_RUN.test(w) || KEYBOARD_ROW.test(w)
    );
    if (mashed.length > 0 && mashed.length >= latinWords.length / 3)
      return "Your message doesn't look like a real enquiry. Please rephrase it.";
    // A long Latin-only message with no spaces at all ("ajshdkajshdkjahsd").
    if (/^[\x21-\x7e]+$/.test(message) && countLinks(message) === 0)
      return "Your message doesn't look like a real enquiry. Please rephrase it.";
  }
  return null;
}

/** Name fields: letters required, no links or markup. */
export function validateName(raw: string, label: string, required: boolean) {
  const name = raw.trim();
  if (!name) return required ? `${label} is required.` : null;
  if (name.length > NAME_MAX_LENGTH) return `${label} is too long.`;
  if (!/\p{L}/u.test(name) || /[<>]/.test(name) || ANY_LINK.test(name))
    return `Please enter a valid ${label.toLowerCase()}.`;
  return null;
}

export function validatePhone(raw: string): string | null {
  const phone = raw.trim();
  if (!phone) return "Phone number is required.";
  const digits = phone.replace(/\D/g, "").length;
  // Lenient: "+65 9123 4567", "6123-4567 ext 12", "9123 4567 (mobile)".
  if (
    phone.length > PHONE_MAX_LENGTH ||
    /[<>]/.test(phone) ||
    ANY_LINK.test(phone) ||
    digits < 6 ||
    digits > 20
  )
    return "Enter a valid phone number.";
  return null;
}

export function validateEmail(raw: string): string | null {
  const email = raw.trim();
  if (!email) return "Email is required.";
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email))
    return "Enter a valid email address.";
  return null;
}

/**
 * Lenient on purpose: real leads type "mycompany.sg", full URLs, or
 * "none yet". Only markup, link-stuffing and non-text junk are rejected.
 */
export function validateWebsite(raw: string): string | null {
  const website = raw.trim();
  if (!website) return "Please enter your company website.";
  if (
    website.length > WEBSITE_MAX_LENGTH ||
    /[<>[\]]/.test(website) ||
    countLinks(website) > 1 ||
    !/[\p{L}\p{N}]/u.test(website)
  )
    return "Please enter a valid company website.";
  return null;
}

export function composeGptAdsMessage(website: string, budget: string) {
  return (
    "Source: /GPTads\nCompany website: " +
    website +
    "\nMonthly advertising budget: " +
    budget
  );
}

export interface ContactContentInput {
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  service: string;
  message: string;
  website?: string;
  budget?: string;
}

/**
 * Full server-side content check. Returns the first problem found as a
 * user-facing message, or null if the submission is acceptable.
 */
export function validateContactContent(input: ContactContentInput) {
  const service = input.service.trim();
  const isGptAds = service === GPTADS_SERVICE;

  const fieldError =
    validateName(input.firstName, "First name", true) ??
    validateName(input.lastName, "Last name", !isGptAds) ??
    validatePhone(input.phone) ??
    validateEmail(input.email);
  if (fieldError) return fieldError;

  if (isGptAds) {
    // The GPT Ads form has no free-text message: its "message" is built
    // from the website and budget fields, so validate those instead and
    // require the message to be exactly that composition (no junk can be
    // smuggled into the lead notification through this path).
    const website = (input.website ?? "").trim();
    const budget = (input.budget ?? "").trim();
    const websiteError = validateWebsite(website);
    if (websiteError) return websiteError;
    if (!(GPTADS_BUDGET_OPTIONS as readonly string[]).includes(budget))
      return "Please select a monthly ad budget.";
    if (input.message.trim() !== composeGptAdsMessage(website, budget).trim())
      return "Please fill in all required fields with valid values.";
    return null;
  }

  if (service && !(serviceOptions as readonly string[]).includes(service))
    return "Please select a valid service.";
  return validateMessage(input.message);
}
