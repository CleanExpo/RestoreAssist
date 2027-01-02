import bundleAnalyzer from "@next/bundle-analyzer";
import { withBotId } from "botid/next/config";

// RA — /_not-found export was failing during `next build` with
// "TypeError: Invalid URL { input: '' }". Root cause: next-auth/react builds
// its base URL at *module-evaluation* time via
// `parseUrl(NEXTAUTH_URL ?? VERCEL_URL)`. The `??` only falls through on
// null/undefined — NOT on an empty string. When VERCEL_URL is present but
// empty (as it is in some pulled preview envs), `parseUrl("")` runs
// `new URL("")`, which throws and crashes the static export of /_not-found.
// Normalising any blank URL env var to `undefined` here (this file is loaded
// before the build/prerender workers fork) lets next-auth's `??` chain fall
// through to its safe `http://localhost:3000` default. Touches no secrets.
for (const key of [
  "NEXTAUTH_URL",
  "NEXTAUTH_URL_INTERNAL",
  "VERCEL_URL",
  "NEXT_PUBLIC_APP_URL",
  "NEXT_PUBLIC_SITE_URL",
]) {
  if (typeof process.env[key] === "string" && process.env[key].trim() === "") {
    delete process.env[key];
  }
}

const withBundleAnalyzer = bundleAnalyzer({
  enabled: process.env.ANALYZE === "true",
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Standalone output is opt-in via DOCKER_BUILD=1, and ONLY the container
  // build sets it. Turning it on unconditionally would change what `npm start`
  // expects locally and on the sandbox: standalone emits `.next/standalone/
  // server.js` and is started with `node server.js`, not `next start`. Gating
  // it keeps every existing build path byte-identical to today.
  ...(process.env.DOCKER_BUILD === "1" ? { output: "standalone" } : {}),

  typescript: {
    ignoreBuildErrors: true,
  },
  turbopack: {
    // Pin resolution to this repository. Without this, a parent-directory
    // package-lock.json makes Next infer /Users/phill-mac as the workspace
    // root and trace unrelated files into the build graph.
    root: process.cwd(),
  },
  async redirects() {
    // Legacy / muscle-memory auth route aliases. Password managers and
    // browser autofill commonly point at /signin, /register, /onboarding;
    // canonical routes in the app router are /login, /signup, /setup.
    // 308 keeps method + body intact (matters for password-manager POSTs).
    // RA-7540: /auth/signup 404'd while /signup works; same alias class as
    // /register and /auth/signin.
    return [
      // The www host serves the same app as the apex with a 200, so every page
      // existed at two URLs and the session cookie at two origins. The apex is
      // the canonical host (metadataBase, the sitemap and all schema use it).
      // Matches the www host only, so the apex, localhost and preview hosts
      // are never redirected. 308 keeps the method and body. Next.js reads the
      // value as an anchored regular expression, so each dot is escaped.
      {
        source: "/:path*",
        has: [{ type: "host", value: "www\\.restoreassist\\.app" }],
        destination: "https://restoreassist.app/:path*",
        permanent: true,
      },
      // Two guides answered the same water damage searches and split them. The
      // category guide's text now lives in the guide that already ranked.
      {
        source: "/resources/water-damage-category-guide",
        destination: "/resources/iicrc-damage-classes",
        permanent: true,
      },
      { source: "/signin", destination: "/login", permanent: true },
      { source: "/auth/signin", destination: "/login", permanent: true },
      { source: "/register", destination: "/signup", permanent: true },
      { source: "/auth/signup", destination: "/signup", permanent: true },
      { source: "/onboarding", destination: "/setup", permanent: true },
      // RA-7552 — client-portal muscle-memory aliases. Bare paths land on
      // the homeowner login (`/portal/login`), not contractor `/login` and
      // not `/dashboard/help`. Token-bearing aliases keep the token so the
      // client opens `/portal/<token>` (the real job view). `/invite/[token]`
      // stays the technician accept page — only the bare `/invite` aliases.
      { source: "/client", destination: "/portal/login", permanent: true },
      { source: "/share", destination: "/portal/login", permanent: true },
      { source: "/invite", destination: "/portal/login", permanent: true },
      {
        source: "/client-portal",
        destination: "/portal/login",
        permanent: true,
      },
      {
        source: "/clientportal",
        destination: "/portal/login",
        permanent: true,
      },
      { source: "/shared", destination: "/portal/login", permanent: true },
      {
        source: "/client/:token",
        destination: "/portal/:token",
        permanent: true,
      },
      {
        source: "/share/:token",
        destination: "/portal/:token",
        permanent: true,
      },
      {
        source: "/client-portal/:token",
        destination: "/portal/:token",
        permanent: true,
      },
      {
        source: "/clientportal/:token",
        destination: "/portal/:token",
        permanent: true,
      },
      {
        source: "/shared/:token",
        destination: "/portal/:token",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    // Marketing funnel pages. The finished designs ship as self-contained
    // static HTML in public/campaigns/; these rewrites expose them at clean,
    // extensionless campaign URLs (the .html paths still resolve directly but
    // the campaign links point at the clean URLs below).
    return [
      {
        source: "/cost-calculator",
        destination: "/campaigns/cost-calculator.html",
      },
      { source: "/30-in-30", destination: "/campaigns/launch-30-in-30.html" },
      {
        source: "/teardown",
        destination: "/campaigns/comparison-teardown.html",
      },
      {
        source: "/features-gallery",
        destination: "/campaigns/features-gallery.html",
      },
    ];
  },
  async headers() {
    // Shared security headers applied to every route
    // RA-1589 — static Content-Security-Policy stopgap.
    //
    // The original plan was a middleware-generated nonce-based CSP; that
    // middleware was never written (see security audit 2026-04-22). This
    // static policy gives us defence-in-depth against stored XSS while the
    // nonce migration is scoped. Anything that would be a stricter policy
    // (removing 'unsafe-inline' for scripts, removing 'unsafe-eval') needs
    // the nonce path + a pass over the 13 dangerouslySetInnerHTML sites
    // and every Stripe/Cloudinary inline widget.
    //
    // Key decisions:
    //   - frame-ancestors 'none' — clickjacking defence (paired with XFO).
    //   - form-action 'self'   — prevents form-submission redirects to
    //                             attacker domains.
    //   - base-uri 'self'      — stops <base> tag hijacks.
    //   - object-src 'none'    — no Flash/Java plugin injection.
    //   - upgrade-insecure-requests — auto-upgrade http:// subresources.
    const cspDirectives = [
      "default-src 'self'",
      // 'unsafe-inline' + 'unsafe-eval' retained until nonce migration. Allow
      // Stripe (checkout), Vercel Analytics, Cloudinary, and the exact pinned
      // loader used by the build-time-gated ElevenLabs support widget. Vercel
      // BotID is proxied same-origin via withBotId() rewrites — no extra entry.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://widget.cloudinary.com https://upload-widget.cloudinary.com https://va.vercel-scripts.com https://unpkg.com/@elevenlabs/convai-widget-embed@0.14.10",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      // i.ytimg.com — YouTube video thumbnails on the /features-gallery campaign page.
      "img-src 'self' data: blob: https://res.cloudinary.com https://*.stripe.com https://lh3.googleusercontent.com https://i.ytimg.com",
      // media-src governs <video>/<audio>. Tutorial/help videos are served from
      // the Cloudinary CDN (res.cloudinary.com); without this they fall back to
      // default-src 'self' and every video fails to load (MEDIA_ERR_SRC_NOT_SUPPORTED).
      "media-src 'self' blob: https://res.cloudinary.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "connect-src 'self' https://api.stripe.com https://*.supabase.co wss://*.supabase.co https://api.cloudinary.com https://vitals.vercel-insights.com",
      // youtube-nocookie.com — click-to-load video embeds on the /features-gallery campaign page.
      "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://www.youtube-nocookie.com",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "upgrade-insecure-requests",
    ].join("; ");

    const sharedHeaders = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "X-XSS-Protection", value: "1; mode=block" },
      {
        key: "Strict-Transport-Security",
        value: "max-age=31536000; includeSubDomains",
      },
      { key: "Content-Security-Policy", value: cspDirectives },
    ];

    return [
      {
        // Public/marketing routes — block camera, mic, and geolocation
        source: "/(.*)",
        headers: [
          ...sharedHeaders,
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
        ],
      },
      {
        // Portal and Dashboard routes — allow camera, mic, and geolocation.
        // Required for: NIR photo documentation (S500 §5.3), voice notes, GPS address auto-fill.
        // This overrides the restrictive policy above for authenticated field-use routes only.
        source: "/(portal|dashboard)(.*)",
        headers: [
          {
            key: "Permissions-Policy",
            value:
              "camera=(self), microphone=(self), geolocation=(self), browsing-topics=()",
          },
        ],
      },
    ];
  },
  // Keep heavy server-only packages external — do NOT bundle into serverless functions.
  // Prevents Turbopack from compiling these packages during `next build`, which was
  // the root cause of the 45-minute build timeout. All packages listed here are
  // server-only (only imported in app/api/ or server lib/ files, never in client components).
  //
  // Categories:
  //   Native binaries:   sharp, puppeteer, exifr — platform-specific .node files
  //   AI SDKs:           @anthropic-ai/sdk, openai, @google/generative-ai
  //   Cloud/infra:       firebase-admin, googleapis, cloudinary, stripe, nodemailer
  //   PDF generation:    pdf-lib, jspdf, pdf-parse
  //   Office formats:    exceljs, mammoth
  //   Media/video:       @remotion/lambda
  //   Utilities:         archiver, jsonwebtoken, bcryptjs, qrcode
  serverExternalPackages: [
    // Native binaries (original set)
    "sharp",
    "puppeteer",
    "firebase-admin",
    "exifr",
    // AI SDKs — large dependency trees, server-only
    "@anthropic-ai/sdk",
    "openai",
    "@google/generative-ai",
    // Cloud / infrastructure
    "googleapis",
    "google-auth-library",
    "cloudinary",
    "stripe",
    "nodemailer",
    // PDF generation / parsing — heavy, server-only
    "pdf-lib",
    "jspdf",
    "pdf-parse",
    // Office formats — server-only
    "exceljs",
    "mammoth",
    // Media / video rendering
    "@remotion/lambda",
    // Utilities — crypto, archiving, QR
    "archiver",
    "jsonwebtoken",
    "bcryptjs",
    "qrcode",
  ],

  // Tenant provisioning runs the repository-pinned Prisma CLI as a child
  // process. These runtime assets are not discoverable from a normal static
  // import, so include only the provisioning route's CLI, engines, config,
  // schema, and tenant migration history in its server trace.
  outputFileTracingIncludes: {
    "/api/cron/provision-tenant-db": [
      "prisma/tenant/**/*",
      "node_modules/prisma/build/**/*",
      "node_modules/prisma/config.*",
      "node_modules/prisma/package.json",
      "node_modules/@prisma/config/**/*",
      "node_modules/@prisma/debug/**/*",
      "node_modules/@prisma/engines/**/*",
      "node_modules/@prisma/get-platform/**/*",
    ],
  },

  // Exclude non-Linux-x64 sharp platform binaries from serverless function bundles.
  // Vercel runs on Linux x64 — the 10 other platform-specific libvips packages
  // add ~140 MB of dead weight that pushes functions over the 250 MB limit.
  // Only @img/sharp-libvips-linux-x64 and @img/sharp-linux-x64 are kept.
  // NOTE: Moved from experimental.outputFileTracingExcludes (deprecated in Next.js 16).
  outputFileTracingExcludes: {
    "*": [
      "node_modules/@img/sharp-libvips-darwin-x64/**",
      "node_modules/@img/sharp-libvips-darwin-arm64/**",
      "node_modules/@img/sharp-libvips-linux-arm/**",
      "node_modules/@img/sharp-libvips-linux-arm64/**",
      "node_modules/@img/sharp-libvips-linux-ppc64/**",
      "node_modules/@img/sharp-libvips-linux-riscv64/**",
      "node_modules/@img/sharp-libvips-linux-s390x/**",
      "node_modules/@img/sharp-libvips-linuxmusl-arm64/**",
      "node_modules/@img/sharp-libvips-linuxmusl-x64/**",
      "node_modules/@img/sharp-wasm32/**",
      // Exclude Darwin/Windows sharp native addons (not needed on Vercel Lambda)
      "node_modules/@img/sharp-darwin-x64/**",
      "node_modules/@img/sharp-darwin-arm64/**",
      "node_modules/@img/sharp-win32-x64/**",
    ],
  },

  experimental: {
    // optimizeCss: true, // Disabled - requires critters

    // proxy.ts matches /api/*, and Next buffers at most 10 MB of a proxied
    // request body — anything past that is silently cut off. Evidence uploads
    // allow 20 MB photos and 100 MB video walkthroughs, so raise the cap just
    // above the largest route limit (the routes still enforce their own).
    proxyClientMaxBodySize: "105mb",

    optimizePackageImports: [
      // Note: packages in serverExternalPackages must NOT be listed here too
      "@hookform/resolvers",
      "@radix-ui/react-accordion",
      "@radix-ui/react-alert-dialog",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-popover",
      "@radix-ui/react-select",
      "@radix-ui/react-tabs",
      "@radix-ui/react-tooltip",
      "cmdk",
      "date-fns",
      "framer-motion",
      "lucide-react",
      "react-day-picker",
      "react-hook-form",
      "recharts",
      "zod",
    ],
  },
  images: {
    // Enable Next.js image optimization (disabled: false)
    // This provides automatic WebP/AVIF conversion, lazy loading, and responsive image sizing
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
        pathname: "/**",
      },
    ],
    // Supported image formats for automatic conversion
    formats: ["image/webp", "image/avif"],
    // Device sizes for responsive images
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    // Image sizes for various breakpoints
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
  },
};

// withBotId wraps nextConfig to add the rewrites Vercel BotID needs
// to proxy its client-side challenge / detection scripts same-origin.
// Docs: https://vercel.com/docs/vercel-botid
export default withBundleAnalyzer(withBotId(nextConfig));
