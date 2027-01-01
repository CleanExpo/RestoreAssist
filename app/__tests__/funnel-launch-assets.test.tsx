// @vitest-environment jsdom
//
// Funnel launch-assets render smoke test (PR #1303 — ra-funnel-launch-assets).
//
// This is the automated stand-in for the manual "open the page and eyeball it"
// check that PR #1303 never got (the worktree had no node_modules, so no build
// or preview was run). It guards the three things that PR fixed against
// regression:
//
//   1. DEAD-LINK GUARD — no anchor renders with href="#". The PR replaced two
//      dead "Coming Soon" href="#" links (app/blog, app/compliance-library)
//      with non-interactive aria-disabled <span> badges. A future edit that
//      re-introduces an href="#" anchor must fail this test.
//
//   2. VIDEO 404 GUARD — the removed HeyGen greeting asset
//      "/videos/heygen/phill-greeting.mp4" must appear NOWHERE in the rendered
//      DOM of app/page.tsx. NOTE: the path still appears in app/page.tsx as a
//      *source comment* documenting the restore path, which is exactly why this
//      is a RENDER test, not a static grep — comments are stripped from the DOM,
//      so a grep would false-positive but the render correctly passes.
//
//   3. FINALIZED COPY GUARD — the finalized (DRAFT) hero proof bullets + primary
//      CTA from the PR are present in the rendered home page.
//
// Approach: React Testing Library + jsdom (the repo's existing component-test
// convention — see components/**/__tests__/*.test.tsx and
// app/capture/[token]/__tests__/page.test.tsx). Heavy / non-deterministic child
// components and Next.js primitives are stubbed so the assertions target the
// hero/funnel markup the PR actually changed, not their internals.

import "@testing-library/jest-dom/vitest";
import { render } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";

// ── Stubs ──────────────────────────────────────────────────────────────────
// framer-motion: render motion.* as plain DOM elements (no animation timers,
// no IntersectionObserver dependency for whileInView).
vi.mock("framer-motion", () => {
  const React = require("react");
  const passthrough = (tag: string) =>
    React.forwardRef(
      (
        {
          children,
          // strip motion-only props so React doesn't warn on unknown DOM attrs
          initial: _initial,
          animate: _animate,
          whileInView: _whileInView,
          whileHover: _whileHover,
          whileTap: _whileTap,
          viewport: _viewport,
          transition: _transition,
          exit: _exit,
          style: _style,
          ...rest
        }: Record<string, unknown>,
        ref: unknown,
      ) => React.createElement(tag, { ref, ...rest }, children as React.ReactNode),
    );
  const motionValue = (v: unknown) => ({
    get: () => v,
    set: () => undefined,
    on: () => () => undefined,
  });
  return {
    motion: new Proxy(
      {},
      { get: (_t, tag: string) => passthrough(tag) },
    ),
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
    useReducedMotion: () => false,
    useScroll: () => ({
      scrollY: motionValue(0),
      scrollYProgress: motionValue(0),
      scrollX: motionValue(0),
      scrollXProgress: motionValue(0),
    }),
    useTransform: (_v: unknown, _a?: unknown, b?: unknown) =>
      motionValue(Array.isArray(b) ? b[0] : b ?? 0),
  };
});

// next/image → plain <img> (jsdom has no Next image loader).
vi.mock("next/image", () => {
  const React = require("react");
  return {
    default: ({ src, alt, fill: _fill, priority: _priority, sizes: _sizes, ...rest }: Record<string, unknown>) =>
      React.createElement("img", { src, alt, ...rest }),
  };
});

// next/link → plain <a> so anchor-href assertions see real hrefs.
vi.mock("next/link", () => {
  const React = require("react");
  return {
    default: ({ href, children, ...rest }: Record<string, unknown>) =>
      React.createElement("a", { href, ...rest }, children as React.ReactNode),
  };
});

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("@/app/fonts/landing", () => ({
  jakarta: {
    className: "font-landing",
    variable: "--font-landing",
  },
  outfit: {
    className: "font-landing-display",
    variable: "--font-landing-display",
  },
}));

// Landing chrome / heavy widgets — render as inert markers. These are NOT the
// subject under test; stubbing them keeps the render deterministic.
vi.mock("@/components/landing/Header", () => ({
  default: () => {
    const React = require("react");
    return React.createElement("header", { "data-testid": "header-stub" });
  },
}));
vi.mock("@/components/landing/Footer", () => ({
  default: () => {
    const React = require("react");
    return React.createElement("footer", { "data-testid": "footer-stub" });
  },
}));
vi.mock("@/components/landing/MobileWorkflowCarousel", () => ({
  default: () => {
    const React = require("react");
    return React.createElement("div", { "data-testid": "carousel-stub" });
  },
}));
vi.mock("@/components/avatar", () => ({
  AvatarOrb: (props: Record<string, unknown>) => {
    const React = require("react");
    return React.createElement("div", {
      "data-testid": "avatar-orb-stub",
      "data-greeting-video-url": (props.greetingVideoUrl as string) ?? "",
    });
  },
  PublicAssistantOrb: () => {
    const React = require("react");
    return React.createElement("div", { "data-testid": "public-assistant-orb-stub" });
  },
}));

import Home from "../page";
import BlogPage from "../blog/page";
import ComplianceLibraryPage from "../compliance-library/page";
import ResourcesClientPage from "../resources/ResourcesClientPage";
import DawnSplitPage from "../landing/dawn-split/page";
import ClaimFolioPage from "../landing/claim-folio/page";
import OperatorAtlasPage from "../landing/operator-atlas/page";
import { LANDING_CONCEPTS } from "@/components/landing/home/landingConcepts";

const DEAD_VIDEO_SRC = "/videos/heygen/phill-greeting.mp4";

const AI_THEATRE_FORBIDDEN = [
  /chat widget/i,
  /AI-powered/i,
  /AI-driven/i,
  /assisted drafting/i,
] as const;

describe("funnel launch assets — render smoke (PR #1303)", () => {
  describe("dead-link guard: no rendered anchor uses href=\"#\"", () => {
    it.each([
      ["app/page.tsx (home)", Home],
      ["app/blog/page.tsx", BlogPage],
      ["app/compliance-library/page.tsx", ComplianceLibraryPage],
    ])("%s has zero href=\"#\" anchors", (_name, Component) => {
      const { container, unmount } = render(<Component />);
      const anchors = Array.from(container.querySelectorAll("a"));
      const deadLinks = anchors.filter(
        (a) => a.getAttribute("href") === "#",
      );
      expect(deadLinks).toHaveLength(0);
      unmount();
    });
  });

  describe("video-404 guard: phill-greeting.mp4 is absent from rendered DOM", () => {
    it.each([
      ["app/page.tsx (home)", Home],
      ["app/blog/page.tsx", BlogPage],
      ["app/compliance-library/page.tsx", ComplianceLibraryPage],
    ])("%s does not reference the removed greeting video", (_name, Component) => {
      const { container, unmount } = render(<Component />);
      expect(container.innerHTML).not.toContain(DEAD_VIDEO_SRC);
      unmount();
    });

    it("home page does not reference the removed greeting video via AvatarOrb", () => {
      const { container, unmount } = render(<Home />);
      expect(container.innerHTML).not.toContain(DEAD_VIDEO_SRC);
      unmount();
    });

    it("home page uses the water-inspection hero photo, not HeyGen video", () => {
      const { container, unmount } = render(<Home />);
      expect(container.innerHTML).toContain(
        "/landing/hero-flooded-home.avif",
      );
      expect(container.innerHTML).not.toContain(DEAD_VIDEO_SRC);
      unmount();
    });
  });

  // RA-8403: a stranger read "Coming Soon" tiles as an unfinished product.
  // Resources lists only what has shipped, and the compliance library is a
  // reference list that names each publisher instead of promising a download.
  describe("no Coming Soon tiles on the resource pages (RA-8403)", () => {
    it.each([
      ["app/compliance-library/page.tsx", ComplianceLibraryPage],
      ["app/resources/ResourcesClientPage.tsx", ResourcesClientPage],
    ])("%s shows no Coming Soon text", (_name, Component) => {
      const { container, unmount } = render(<Component />);
      expect(container.textContent ?? "").not.toMatch(/coming soon/i);
      expect(container.querySelectorAll('[aria-disabled="true"]')).toHaveLength(0);
      unmount();
    });

    it("every compliance reference names its publisher", () => {
      const { container, unmount } = render(<ComplianceLibraryPage />);
      const headings = Array.from(container.querySelectorAll("h3"));
      expect(headings.length).toBeGreaterThan(0);
      const publisherLines = Array.from(container.querySelectorAll("p")).filter(
        (el) => /^Published by \S/.test(el.textContent ?? ""),
      );
      expect(publisherLines).toHaveLength(headings.length);
      // Each reference says where it applies, so an Australian-only code is
      // never presented as covering New Zealand work.
      const scopeLines = Array.from(container.querySelectorAll("p")).filter(
        (el) =>
          /^(Used in Australia and New Zealand|Applies in Australia only)$/.test(
            el.textContent ?? "",
          ),
      );
      expect(scopeLines).toHaveLength(headings.length);
      const text = container.textContent ?? "";
      expect(text).not.toMatch(/work in Australia and\s+New Zealand is measured/);
      unmount();
    });

    it("every resources tile links to a page", () => {
      const { container, unmount } = render(<ResourcesClientPage />);
      const tiles = Array.from(container.querySelectorAll("li"));
      expect(tiles.length).toBeGreaterThan(0);
      for (const tile of tiles) {
        const href = tile.querySelector("a")?.getAttribute("href") ?? "";
        expect(href).toMatch(/^\//);
      }
      unmount();
    });
  });

  describe("folio index is reachable by screen reader", () => {
    it("every page-section link has an accessible name, not just a numeral", () => {
      const { container, unmount } = render(<Home />);
      const nav = container.querySelector('nav[aria-label="Page sections"]');
      expect(nav).not.toBeNull();
      const links = Array.from(nav!.querySelectorAll("a"));
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        const name = link.getAttribute("aria-label");
        // The visible text is the numeral ("01"). The accessible name has to
        // be the section title as well, both as aria-label and as text a
        // reader can find inside the link.
        expect(name).toMatch(/^\d{2}\s+\S/);
        expect(link.textContent).toContain(name!.replace(/^\d+\s+/, ""));
      }
      unmount();
    });

    it("marks exactly one page-section link as the current one", () => {
      const { container, unmount } = render(<Home />);
      const nav = container.querySelector('nav[aria-label="Page sections"]');
      const current = Array.from(
        nav!.querySelectorAll('a[aria-current="true"]'),
      );
      // Scroll-spy starts on #overview; without aria-current a later refactor
      // could drop active-section semantics and the label test alone would
      // still pass.
      expect(current).toHaveLength(1);
      expect(current[0].getAttribute("href")).toBe("#overview");
      unmount();
    });
  });

  describe("premium hero copy / CTA is present", () => {
    it("home page renders the primary trial CTA", () => {
      const { container, unmount } = render(<Home />);
      expect(container.textContent).toContain("Start free — 15-day trial");
      unmount();
    });

    it.each([
      "One System. Fewer Gaps. More Confidence.",
      "Office and Field. One System.",
      // Hero copy approved 12/10/2026 (828c55b59), confirmed by the founder 16/10/2026.
      "Less paperwork. More time to run your restoration business.",
      "Capture site evidence, prepare IICRC-aligned reports, and manage scopes and invoices in one connected workspace.",
      "Who your software works for tells you everything.",
      "RestoreAssist has one customer: the restorer.",
      "If a location wasn't recorded, we say so",
      // Founder ruling R3 (21/12/2026, D-036): the customer water standard.
      "AS-IICRC S500:2025",
      "What's included in the free trial?",
      "Same job. Two systems. Too many gaps.",
      "Prove it on your next claim",
      "How does pricing work?",
      "Watch how RestoreAssist runs a job",
    ])("home page renders brand/trust signal: %s", (copy) => {
      const { container, unmount } = render(<Home />);
      expect(container.textContent).toContain(copy);
      unmount();
    });
  });

  describe("daylight / no-AI-feel guard", () => {
    it("home page does not surface AI product theatre language", () => {
      const { container, unmount } = render(<Home />);
      const text = container.textContent ?? "";
      const forbidden = [
        /chat widget/i,
        /AI-powered/i,
        /AI-driven/i,
        /assisted drafting/i,
      ];
      for (const pattern of forbidden) {
        expect(text).not.toMatch(pattern);
      }
      unmount();
    });

    it("home page states Basic works without a key, not a BYOK wall", () => {
      const { container, unmount } = render(<Home />);
      const text = container.textContent ?? "";
      expect(text).toContain("Do I need my own AI key?");
      expect(text).toContain("Basic reports work without an API key");
      expect(text).not.toContain(
        "Drafting runs on your workspace Anthropic or OpenAI key — your spend, your control.",
      );
      unmount();
    });

    it("home page stays on the daylight canvas (no dark SaaS shell)", () => {
      const { container, unmount } = render(<Home />);
      const root = container.firstElementChild as HTMLElement | null;
      expect(root?.className ?? "").toContain("bg-[#F0F3F6]");
      expect(root?.className ?? "").not.toMatch(/bg-slate-900|bg-zinc-950|bg-black/);
      unmount();
    });
  });

  describe("archived landing presentations (kept, not nav-linked)", () => {
    it("public nav does not expose Home version switching", () => {
      const { container, unmount } = render(<Home />);
      const text = container.textContent ?? "";
      expect(text).not.toContain("Home 1");
      expect(text).not.toContain("Home 2");
      expect(text).not.toContain("Home 3");
      expect(text).not.toContain("Dawn Split (archive)");
      expect(container.querySelector("#homes-menu")).toBeNull();
      unmount();
    });

    it.each([
      ["Dawn Split archive", DawnSplitPage, "/landing/hero-flooded-home.avif"],
      ["Claim Spine alias", ClaimFolioPage, "/landing/hero-flooded-home.avif"],
      ["Dual Plane archive", OperatorAtlasPage, "/landing/hero-flooded-home.avif"],
    ] as const)(
      "%s still renders shared hero content",
      (_name, Component, heroSrc) => {
        const { container, unmount } = render(<Component />);
        const text = container.textContent ?? "";
        expect(text).toContain("RestoreAssist");
        expect(text).toContain("Start free — 15-day trial");
        expect(text).toContain(
          "Less paperwork. More time to run your restoration business.",
        );
        expect(text).toContain(
          "Capture site evidence, prepare IICRC-aligned reports, and manage scopes and invoices in one connected workspace.",
        );
        expect(container.innerHTML).toContain(heroSrc);
        for (const pattern of AI_THEATRE_FORBIDDEN) {
          expect(text).not.toMatch(pattern);
        }
        unmount();
      },
    );

    it("landing homes registry still lists live + archive routes", () => {
      const hrefs = LANDING_CONCEPTS.map((h) => h.href);
      expect(hrefs).toContain("/");
      expect(hrefs).toContain("/landing/dawn-split");
      expect(hrefs).toContain("/landing/claim-folio");
      expect(hrefs).toContain("/landing/operator-atlas");
    });
  });
});
