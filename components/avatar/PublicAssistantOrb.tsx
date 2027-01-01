"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { AvatarOrb } from "./AvatarOrb";
import { MARGOT_WELCOME } from "@/lib/margot-surface";
import { isCapacitorIOS } from "@/lib/capacitor";

/** Routes where the floating public assistant should stay hidden. */
const HIDDEN_PREFIXES = [
  "/dashboard",
  "/portal",
  "/api",
  "/capture",
  "/sign",
  "/invite",
  "/onboarding",
  "/setup",
] as const;

/**
 * Floating Margot assistant for public marketing surfaces.
 * Same identity as the client Chatbot (avatar, name, accent).
 * Hidden on authenticated app shells that already mount Margot.
 *
 * Mounted only after client hydration so pathname + entrance animation
 * cannot diverge from the SSR tree (avoids React hydration mismatch).
 */
export function PublicAssistantOrb() {
  const pathname = usePathname() || "/";
  const [mounted, setMounted] = useState(false);
  const [iosShell, setIosShell] = useState(false);
  const [signupReady, setSignupReady] = useState(false);
  const onSignup = pathname === "/signup";

  useEffect(() => {
    setIosShell(isCapacitorIOS());
    setMounted(true);
  }, []);

  // On /signup the launcher waits for a click or for the browser to go
  // idle, so it is not the thing the first paint has to draw.
  useEffect(() => {
    if (!onSignup) return;
    let shown = false;
    const show = () => {
      if (shown) return;
      shown = true;
      setSignupReady(true);
    };
    window.addEventListener("pointerdown", show, { once: true, passive: true });
    window.addEventListener("keydown", show, { once: true });
    const idle =
      "requestIdleCallback" in window
        ? window.requestIdleCallback(show, { timeout: 8000 })
        : setTimeout(show, 8000);
    return () => {
      window.removeEventListener("pointerdown", show);
      window.removeEventListener("keydown", show);
      if ("cancelIdleCallback" in window && typeof idle === "number") {
        window.cancelIdleCallback(idle);
      } else {
        clearTimeout(idle);
      }
    };
  }, [onSignup]);

  // Apple 3.1.1: its chat offers "Get Started" (/signup), which the iOS
  // shell must not show. Mount-gated, so it never paints before this check.
  if (!mounted || iosShell || (onSignup && !signupReady)) return null;

  const hidden = HIDDEN_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  if (hidden) return null;

  return (
    <AvatarOrb
      className="fixed right-6 bottom-6 z-[100]"
      size={64}
      greetingText={MARGOT_WELCOME}
      suppressAutoGreeting={pathname === "/report-check" || pathname === "/report-check/"}
    />
  );
}
