// Strict per-email submission limit for /api/contact.
//
// One Durable Object instance per email address (named by a SHA-256 hash
// of the normalised address, so no raw email is stored). A Durable Object
// is a single-threaded, globally unique instance, and its SQLite storage
// is synchronous: hit() below counts and records a submission with no
// `await` in between, so concurrent submissions for the same address can't
// interleave — exactly CONTACT_EMAIL_LIMIT are allowed per window, even if
// they all arrive at once.
//
// Exported from custom-worker.ts (the Worker entry point); never imported
// by Next.js code. The route reaches it through the CONTACT_EMAIL_LIMITER
// binding — see checkEmailRateLimit() in src/lib/lead-quality.ts.

import { DurableObject } from "cloudflare:workers";

/** Accepted submissions allowed per address per window. */
export const CONTACT_EMAIL_LIMIT = 3;
/** Sliding window length: 10 minutes. */
export const CONTACT_EMAIL_WINDOW_MS = 10 * 60 * 1000;

export interface EmailLimitResult {
  allowed: boolean;
  /** Submissions counted in the current window (including this one if allowed). */
  count: number;
  /** When the oldest counted submission leaves the window (ms epoch). */
  retryAt: number;
}

export class ContactEmailLimiter extends DurableObject {
  private ensureTable() {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS hits (ts INTEGER NOT NULL)"
    );
  }

  /** Counts this submission if the address is under its limit. */
  hit(): EmailLimitResult {
    const now = Date.now();
    const windowStart = now - CONTACT_EMAIL_WINDOW_MS;
    const sql = this.ctx.storage.sql;

    // All synchronous — no other request for this address can run between
    // the count and the insert.
    this.ensureTable();
    sql.exec("DELETE FROM hits WHERE ts <= ?", windowStart);
    const row = sql
      .exec<{ n: number; oldest: number | null }>(
        "SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM hits"
      )
      .one();
    const count = Number(row.n);
    const oldest = row.oldest === null ? now : Number(row.oldest);

    if (count >= CONTACT_EMAIL_LIMIT)
      return {
        allowed: false,
        count,
        retryAt: oldest + CONTACT_EMAIL_WINDOW_MS,
      };

    sql.exec("INSERT INTO hits (ts) VALUES (?)", now);
    // Clean-up alarm once this window has passed (storage stays tiny).
    void this.ctx.storage.setAlarm(now + CONTACT_EMAIL_WINDOW_MS + 1_000);
    return {
      allowed: true,
      count: count + 1,
      retryAt: oldest + CONTACT_EMAIL_WINDOW_MS,
    };
  }

  /** Drops expired entries; deletes the object's storage once it's empty. */
  async alarm() {
    this.ensureTable();
    this.ctx.storage.sql.exec(
      "DELETE FROM hits WHERE ts <= ?",
      Date.now() - CONTACT_EMAIL_WINDOW_MS
    );
    const { n } = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM hits")
      .one();
    if (Number(n) === 0) await this.ctx.storage.deleteAll();
    else
      await this.ctx.storage.setAlarm(
        Date.now() + CONTACT_EMAIL_WINDOW_MS + 1_000
      );
  }
}
