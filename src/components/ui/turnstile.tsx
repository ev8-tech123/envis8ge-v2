"use client";

import { useEffect, useRef } from "react";

/**
 * Cloudflare Turnstile widget (Managed mode is configured on the widget
 * in the Cloudflare dashboard). The token it produces is verified
 * server-side via Siteverify in /api/contact — this component only
 * collects it.
 *
 * The site key is public. In `next dev` it falls back to Cloudflare's
 * always-pass TEST key; production builds must set
 * NEXT_PUBLIC_TURNSTILE_SITE_KEY (a missing key logs an error and the
 * server rejects submissions, rather than silently using a test key).
 */
export const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
  (process.env.NODE_ENV === "development" ? "1x00000000000000000000AA" : "");

const SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: Record<string, unknown>
  ): string | undefined;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<void> | null = null;

function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        scriptPromise = null;
        reject(new Error("Failed to load Cloudflare Turnstile."));
      };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

export function Turnstile({
  onToken,
  resetSignal = 0,
  className,
}: {
  /** Called with a fresh token, or "" when the token expires/errors/resets. */
  onToken: (token: string) => void;
  /** Increment to reset the widget (tokens are single-use). */
  resetSignal?: number;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const onTokenRef = useRef(onToken);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) {
      console.error(
        "Turnstile: NEXT_PUBLIC_TURNSTILE_SITE_KEY is not set — the form cannot be verified."
      );
      return;
    }
    let cancelled = false;
    loadTurnstileScript()
      .then(() => {
        if (cancelled || !containerRef.current || !window.turnstile) return;
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          action: "contact",
          theme: "light",
          size: "flexible",
          callback: (token: string) => onTokenRef.current(token),
          "expired-callback": () => onTokenRef.current(""),
          "error-callback": () => onTokenRef.current(""),
        });
      })
      .catch((error) => console.error(error));
    return () => {
      cancelled = true;
      if (widgetIdRef.current) window.turnstile?.remove(widgetIdRef.current);
      widgetIdRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (resetSignal && widgetIdRef.current) {
      onTokenRef.current("");
      window.turnstile?.reset(widgetIdRef.current);
    }
  }, [resetSignal]);

  return <div ref={containerRef} className={className} />;
}
