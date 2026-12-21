"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Fetches a server-signed form-session token from /api/contact/session
 * when the form mounts. /api/contact uses it to enforce the minimum
 * time between the form loading and being submitted — the timestamp is
 * set and signed by the server, so it can't be faked from the browser.
 */
export function useFormSession() {
  const tokenRef = useRef("");

  const refresh = useCallback(async () => {
    tokenRef.current = "";
    try {
      const response = await fetch("/api/contact/session", {
        cache: "no-store",
      });
      if (!response.ok) return;
      const data = (await response.json()) as { token?: string };
      tokenRef.current = data.token ?? "";
    } catch {
      /* The server will ask the visitor to refresh if this never arrives. */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const getToken = useCallback(() => tokenRef.current, []);

  return { getToken, refresh };
}

/** Server error codes that mean the form-session token must be replaced. */
export function isFormSessionError(code: unknown) {
  return code === "form_session_invalid" || code === "form_session_expired";
}
