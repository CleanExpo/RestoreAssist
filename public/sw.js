/**
 * NIR Field Offline Service Worker
 * Implements OFFLINE_REQUIREMENTS.fullOfflineCapability from nir-field-reality-spec.ts
 *
 * Caching strategy:
 *   /_next/static/**  → Cache-first, permanent (content-hashed filenames)
 *   /api/**           → Network-only, no cache (auth-protected, fresh data required)
 *   Public HTML only  → Network-first, fallback to cache
 *   Other documents   → Network-only, public offline fallback
 *
 * Background Sync:
 *   Listens for 'nir-inspection-sync' tag registered by nir-sync-queue.ts
 *   Posts NIR_SYNC_TRIGGER message to all clients to drain the IndexedDB queue
 *
 * Version this file when changing the cache strategy or precache list.
 * Old caches are pruned on activate.
 */

/**
 * RA-1767 — STOP before bumping NIR_VERSION.
 *
 * Bumping this version invalidates CACHE_APP and CACHE_STATIC, so every
 * offline user loses the cached app shell on next reload. Only bump when
 * one of these is actually changing:
 *
 *   ✓ The fetch handler logic (network-first / cache-first decisions)
 *   ✓ The cache strategy or precache list (PRECACHE_URLS)
 *   ✓ The /offline page itself (app/offline/**): a phone with the app keeps
 *     the page it has until this file changes. offline-page-version.test.ts
 *     fails until it does.
 *   ✓ The sync event handler signature/behaviour
 *   ✓ Anything else that the SW itself executes
 *
 * Do NOT bump for:
 *
 *   ✗ Adding a new entry type to lib/nir-sync-queue.ts QueueEntryType.
 *     The drain runs in the client tab, not in the SW — the SW only
 *     fires the NIR_SYNC_TRIGGER message and doesn't care which type
 *     of entry the client drains.
 *   ✗ Changing the payload shape of a queued entry — same reason.
 *   ✗ Changing the drain endpoint (entry.endpoint is read client-side).
 *   ✗ Adding a new client-side helper that talks to the queue.
 *
 * Cost of an unnecessary bump: every device with the old SW loses
 * /_next/static/** + /, /portal/inspections, /offline from cache the
 * next time they open the app. They re-download the shell, which on
 * a flaky connection means a blank screen until the network catches up.
 */
// Bumped: private documents are no longer cached; retire old account HTML.
// Keep this namespace for MIME recovery: validate/repair only the requested
// asset entry below, preserving usable cached assets and offline documents.
// RA-7877: the install step now also caches the /_next/static files the
// /offline page needs, so a cold start with no signal can run its JavaScript.
// nir-v2.4: /offline lists the jobs kept on the device. A phone that already had
// the app kept the page from before, because this file had not changed.
const NIR_VERSION = "nir-v2.4";
const CACHE_APP = `${NIR_VERSION}-app`;
const CACHE_STATIC = `${NIR_VERSION}-static`;
const ALL_CACHES = [CACHE_APP, CACHE_STATIC];
const IS_LOCAL_DEV =
  self.location.hostname === "localhost" ||
  self.location.hostname === "127.0.0.1";

/**
 * Pages to precache on install so the app shell is immediately available offline.
 * Keep this list small — only the inspection workflow entry points.
 */
const PRECACHE_URLS = ["/", "/offline"];
// Present in the /offline page's markup (app/offline/page.tsx); install requires it.
const OFFLINE_SHELL_MARKER = 'data-offline-shell="ra-offline-shell-v1"';

// ─── LOCAL DEV: self-destruct ─────────────────────────────────────────────────
// A leftover SW from a prior session cache-firsts /_next/static and serves
// stale Turbopack chunks ("module factory is not available"). When this
// updated sw.js activates on localhost, wipe nir-* caches, unregister, and
// reload open clients so development never runs under a controlling SW.
if (IS_LOCAL_DEV) {
  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });
  self.addEventListener("activate", (event) => {
    event.waitUntil(
      (async () => {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith("nir-"))
            .map((key) => caches.delete(key)),
        );
        await self.registration.unregister();
        const clients = await self.clients.matchAll({ type: "window" });
        for (const client of clients) {
          client.navigate(client.url);
        }
      })(),
    );
  });
} else {
  // ─── INSTALL ──────────────────────────────────────────────────────────────────

  self.addEventListener("install", (event) => {
    event.waitUntil(
      caches
        .open(CACHE_APP)
        .then((cache) =>
          // addAll is atomic — if any URL fails, no URLs are cached
          // Use individual add() calls so a 404 on one page doesn't break the whole install
          Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))),
        )
        // RA-7877: the offline page and the files it runs from are the one
        // thing a no-signal cold start cannot do without. If this version cannot
        // hold all of them, the install FAILS, so the previous worker and its
        // working caches stay in place instead of being pruned on activate.
        .then(() => precacheOfflineShellAssets())
        .then(() => {
          // Take control immediately — don't wait for existing tabs to close
          self.skipWaiting();
        }),
    );
  });

  // ─── ACTIVATE ─────────────────────────────────────────────────────────────────

  self.addEventListener("activate", (event) => {
    event.waitUntil(
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) => !ALL_CACHES.includes(key))
              .map((key) => caches.delete(key)),
          ),
        )
        .then(() => {
          // Claim all existing clients immediately
          self.clients.claim();
        }),
    );
  });

  // ─── FETCH ────────────────────────────────────────────────────────────────────

  self.addEventListener("fetch", (event) => {
    const { request } = event;
    const url = new URL(request.url);

    // Only handle same-origin GET requests
    if (request.method !== "GET") return;
    if (url.origin !== self.location.origin) return;

    // Account-specific documents and API responses must never be served from
    // another account's browser cache. API matching precedes file extensions.
    if (url.pathname.startsWith("/api/")) {
      event.respondWith(networkOnlyWithOfflineStub(request));
      return;
    }
    const isDocument = request.mode === "navigate" || request.destination === "document";
    const isPublicDocument = url.pathname === "/" || url.pathname === "/offline";
    if (isDocument && !isPublicDocument) {
      event.respondWith(privateDocumentWithOfflineFallback(request));
      return;
    }

    // ── Next.js static assets — cache-first (content-hashed, safe to cache forever)
    if (url.pathname.startsWith("/_next/static/")) {
      event.respondWith(cacheFirst(request, CACHE_STATIC));
      return;
    }

    // ── Static public assets (images, fonts, manifest)
    if (
      url.pathname.startsWith("/fonts/") ||
      url.pathname.match(/\.(png|jpg|jpeg|svg|ico|webp|woff|woff2)$/)
    ) {
      event.respondWith(cacheFirst(request, CACHE_STATIC));
      return;
    }

    // Only explicitly public documents can enter the shared HTML cache.
    event.respondWith(isPublicDocument
      ? networkFirstWithOfflineFallback(request)
      : privateDocumentWithOfflineFallback(request));
  });

  // ─── BACKGROUND SYNC ──────────────────────────────────────────────────────────

  self.addEventListener("sync", (event) => {
    if (
      event.tag === "nir-inspection-sync" ||
      event.tag === "evidence-upload-sync"
    ) {
      // Both tags drain via the same client-side handler — the client reads
      // the SW message and each queue module (nir-sync-queue, evidence-upload-queue)
      // decides what to drain. RA-1462.
      event.waitUntil(triggerClientSync(event.tag));
    }
  });
}

// ─── STRATEGY IMPLEMENTATIONS ─────────────────────────────────────────────────

/**
 * Cache-first: return cached version if available, otherwise fetch and cache.
 * Used for content-hashed static assets that never change at the same URL.
 */
async function cacheFirst(request, cacheName) {
  let cache;
  try {
    cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached && isCacheableAsset(request, cached)) return cached;
    // A gateway/login HTML response can be 200 at a chunk URL. Remove only
    // that invalid entry so a recovered network can supply the actual asset.
    if (cached) await cache.delete(request);
  } catch {
    // Unavailable/quota-limited cache storage must not prevent a network load.
  }

  try {
    const response = await fetch(request);
    if (cache && isCacheableAsset(request, response)) {
      try {
        await cache.put(request, response.clone());
      } catch {
        // Serving the asset does not depend on successfully caching it.
      }
    }
    return response;
  } catch {
    return new Response("Asset unavailable offline", { status: 503 });
  }
}

function isCacheableAsset(request, response) {
  if (!response.ok) return false;
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/_next/static/")) return true;
  if (response.redirected) return false;
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (/\.m?js$/.test(path)) {
    return /^(text|application)\/(javascript|ecmascript|x-javascript)$/.test(type);
  }
  if (path.endsWith(".css")) return type === "text/css";
  return true;
}

/**
 * RA-7877: caching /offline's HTML alone is not enough. Its capture form is
 * JavaScript, and a cold start with no signal has no network to fetch the
 * /_next/static chunks from. Read this version's cached /offline HTML, find
 * every static file it names and cache each one through the same validity check
 * the fetch handler uses. Anything missing rejects, which fails the install.
 */
async function precacheOfflineShellAssets() {
  // Read only THIS version's caches. A page left in an older cache must never
  // stand in for the new one: the old caches are deleted on activate.
  const appCache = await caches.open(CACHE_APP);
  const shell = await appCache.match("/offline");
  if (!shell) throw new Error("The offline page could not be cached");
  const html = await shell.clone().text();
  // A 200 page that is not the offline shell (a gateway, a login or an error page)
  // must never replace a working one.
  if (!html.includes(OFFLINE_SHELL_MARKER)) throw new Error("The cached /offline is not the offline shell");
  const found = new Set(
    (html.match(/\/_next\/static\/[^"'\s\\<>)]+/g) || []).map((path) =>
      path.replace(/&amp;/g, "&"),
    ),
  );
  if (![...found].some((path) => /\.js(\?|$)/.test(path))) {
    throw new Error("The offline shell names no JavaScript to cache");
  }
  const cache = await caches.open(CACHE_STATIC);
  const results = await Promise.allSettled(
    [...found].map(async (path) => {
      const request = new Request(new URL(path, self.location.origin).href);
      if (await cache.match(request)) return;
      const response = await fetch(request);
      if (!isCacheableAsset(request, response)) throw new Error("Not cacheable: " + path);
      await cache.put(request, response);
    }),
  );
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("The offline page's files could not all be cached");
  }
}

async function privateDocumentWithOfflineFallback(request) {
  return fetch(request).catch(async () =>
    (await caches.match("/offline")) || new Response(
      "Reconnect to verify your account. Saved offline work is preserved.",
      { status: 503 },
    ),
  );
}

/**
 * Network-first: try the network, fall back to cache, fall back to offline shell.
 * Used for app pages that should show fresh content but must work offline.
 */
async function networkFirstWithOfflineFallback(request) {
  try {
    const response = await fetch(request);

    // Cache successful HTML responses for offline fallback
    if (
      response.ok &&
      !response.redirected &&
      response.headers.get("content-type")?.includes("text/html")
    ) {
      const cache = await caches.open(CACHE_APP);
      cache.put(request, response.clone());
    }

    return response;
  } catch {
    // Network failed — try cache
    const cached = await caches.match(request);
    if (cached) return cached;

    // Try the root offline shell
    const shell = await caches.match("/");
    if (shell) return shell;

    return new Response(
      `<!DOCTYPE html>
      <html lang="en-AU">
        <head><meta charset="utf-8"><title>RestoreAssist — Offline</title></head>
        <body>
          <h1>You are offline</h1>
          <p>Your inspection data is saved locally and will sync when you reconnect.</p>
        </body>
      </html>`,
      { status: 200, headers: { "Content-Type": "text/html" } },
    );
  }
}

/**
 * Network-only for API routes — returns a structured offline stub on failure.
 * The stub signals to nir-sync-queue.ts that the request should be queued.
 */
async function networkOnlyWithOfflineStub(request) {
  try {
    return await fetch(request);
  } catch {
    return new Response(
      JSON.stringify({
        error: "offline",
        message: "Request queued for sync when connectivity is restored.",
        shouldQueue: true,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "X-NIR-Offline": "true",
        },
      },
    );
  }
}

/**
 * Signal all active clients to drain the IndexedDB sync queue.
 * The nir-sync-queue.ts initSyncOnReconnect() listener handles the actual drain.
 */
async function triggerClientSync(tag) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  clients.forEach((client) =>
    client.postMessage({
      type: "NIR_SYNC_TRIGGER",
      source: "background-sync",
      tag: tag || "nir-inspection-sync",
    }),
  );
}
