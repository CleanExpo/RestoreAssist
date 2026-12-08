import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PDFDocument } from "pdf-lib";
import { embedLogo, loadLogo, sniffLogoKind } from "../logo";

/**
 * RA-9025: the one logo loader. Every PDF renderer goes through it, so each
 * rule here is a rule for every document.
 */

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const JPEG_HEAD = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const allowAll = async () => true;

function respond(body: BodyInit | null, init: ResponseInit = {}): typeof fetch {
  return vi.fn(async () => new Response(body, init)) as unknown as typeof fetch;
}

/** A fetch that never answers, but rejects when its signal aborts. */
function hangingFetch(): typeof fetch {
  return vi.fn(
    (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  ) as unknown as typeof fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sniffLogoKind", () => {
  it("reads PNG and JPEG signatures and nothing else", () => {
    expect(sniffLogoKind(new Uint8Array(PNG_1PX))).toBe("png");
    expect(sniffLogoKind(JPEG_HEAD)).toBe("jpg");
    expect(sniffLogoKind(new TextEncoder().encode("<svg></svg>"))).toBeNull();
    expect(sniffLogoKind(new Uint8Array([0x89, 0x50]))).toBeNull();
  });
});

describe("loadLogo", () => {
  it("returns the bytes and kind for a PNG, whatever the URL or header says", async () => {
    const result = await loadLogo("https://cdn.example.com/logo.jpg", {
      isSafe: allowAll,
      fetchImpl: respond(PNG_1PX, { headers: { "content-type": "image/jpeg" } }),
    });
    expect(result.outcome).toBe("ok");
    expect(result.kind).toBe("png");
    expect(result.bytes?.byteLength).toBe(PNG_1PX.byteLength);
  });

  it("never fetches a URL the guard blocks", async () => {
    const fetchImpl = respond(PNG_1PX);
    const result = await loadLogo("https://169.254.169.254/latest/meta-data/", {
      fetchImpl,
    });
    expect(result.outcome).toBe("blocked");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses plain http with the default guard", async () => {
    const fetchImpl = respond(PNG_1PX);
    const result = await loadLogo("http://cdn.example.com/logo.png", { fetchImpl });
    expect(result.outcome).toBe("blocked");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("re-checks a redirect target and does not follow one to a blocked host", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === "https://cdn.example.com/logo.png") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://internal.example/secret.png" },
        });
      }
      return new Response(PNG_1PX);
    }) as unknown as typeof fetch;
    const isSafe = vi.fn(async (url: string) => !url.includes("internal"));

    const result = await loadLogo("https://cdn.example.com/logo.png", { fetchImpl, isSafe });

    expect(result.outcome).toBe("blocked");
    expect(isSafe).toHaveBeenCalledWith("https://internal.example/secret.png");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchImpl).mock.calls[0][1]).toMatchObject({ redirect: "manual" });
  });

  it("follows a redirect to a safe host", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith("/a")
        ? new Response(null, { status: 301, headers: { location: "/b" } })
        : new Response(PNG_1PX),
    ) as unknown as typeof fetch;
    const result = await loadLogo("https://cdn.example.com/a", { fetchImpl, isSafe: allowAll });
    expect(result.outcome).toBe("ok");
    expect(vi.mocked(fetchImpl).mock.calls[1][0]).toBe("https://cdn.example.com/b");
  });

  it("stops after the redirect limit", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "/again" } }),
    ) as unknown as typeof fetch;
    const result = await loadLogo("https://cdn.example.com/x", {
      fetchImpl,
      isSafe: allowAll,
      maxRedirects: 2,
    });
    expect(result.outcome).toBe("blocked");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses a body whose Content-Length is over the cap, before reading it", async () => {
    // The body itself fits under the cap, so only the header check can refuse it.
    const result = await loadLogo("https://cdn.example.com/big.png", {
      isSafe: allowAll,
      maxBytes: PNG_1PX.byteLength + 10,
      fetchImpl: respond(PNG_1PX, { headers: { "content-length": "999999" } }),
    });
    expect(result.outcome).toBe("too-large");
  });

  it("refuses a streamed body that grows past the cap with no Content-Length", async () => {
    // A finite body (2 KB of PNG-signed bytes) so a missing count fails fast
    // with outcome "ok" instead of hanging.
    const body = new Uint8Array(2048);
    body.set(PNG_1PX.subarray(0, 8));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= body.length) return controller.close();
        controller.enqueue(body.subarray(sent, sent + 64));
        sent += 64;
      },
    });
    const result = await loadLogo("https://cdn.example.com/endless.png", {
      isSafe: allowAll,
      maxBytes: 1000,
      fetchImpl: respond(stream),
    });
    expect(result.outcome).toBe("too-large");
  });

  it("refuses bytes that are not PNG or JPEG", async () => {
    const result = await loadLogo("https://cdn.example.com/logo.png", {
      isSafe: allowAll,
      fetchImpl: respond("<html>not an image</html>", {
        headers: { "content-type": "image/png" },
      }),
    });
    expect(result.outcome).toBe("bad-type");
    expect(result.bytes).toBeNull();
  });

  it("returns other image bytes when PNG/JPEG is not required", async () => {
    const result = await loadLogo("https://cdn.example.com/logo.webp", {
      isSafe: allowAll,
      requirePngOrJpeg: false,
      fetchImpl: respond("RIFF....WEBP"),
    });
    expect(result.outcome).toBe("ok");
    expect(result.kind).toBeNull();
    expect(result.bytes).not.toBeNull();
  });

  it("reports a non-2xx answer as unavailable", async () => {
    const result = await loadLogo("https://cdn.example.com/gone.png", {
      isSafe: allowAll,
      fetchImpl: respond(null, { status: 404 }),
    });
    expect(result.outcome).toBe("unavailable");
  });

  it("times out a fetch that never answers", async () => {
    const started = Date.now();
    const result = await loadLogo("https://cdn.example.com/slow.png", {
      isSafe: allowAll,
      timeoutMs: 100,
      fetchImpl: hangingFetch(),
    });
    expect(result.outcome).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("times out a guard (DNS lookup) that never answers", async () => {
    const result = await loadLogo("https://cdn.example.com/slow.png", {
      isSafe: () => new Promise<boolean>(() => {}),
      timeoutMs: 100,
      fetchImpl: respond(PNG_1PX),
    });
    expect(result.outcome).toBe("timeout");
  });

  describe("an unusable numeric option falls back to the default limit", () => {
    it.each([Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY, 2147483647, 2147483648, 4294967296])(
      "timeoutMs %s does not throw",
      async (timeoutMs) => {
        const result = await loadLogo("https://cdn.example.com/logo.png", {
          isSafe: allowAll,
          timeoutMs,
          fetchImpl: respond(PNG_1PX),
        });
        expect(result.outcome).toBe("ok");
      },
    );

    it.each([Number.NaN, -1, 0, Number.POSITIVE_INFINITY, 10 * 1024 * 1024])(
      "maxBytes %s keeps the 1 MB cap",
      async (maxBytes) => {
        const big = new Uint8Array(1024 * 1024 + 1);
        big.set(PNG_1PX.subarray(0, 8));
        const result = await loadLogo("https://cdn.example.com/big.png", {
          isSafe: allowAll,
          maxBytes,
          fetchImpl: respond(big),
        });
        expect(result.outcome).toBe("too-large");
      },
    );

    it("a timeoutMs above 3 s cannot loosen the deadline", async () => {
      const started = Date.now();
      const result = await loadLogo("https://cdn.example.com/slow.png", {
        isSafe: allowAll,
        timeoutMs: 60_000,
        fetchImpl: hangingFetch(),
      });
      expect(result.outcome).toBe("timeout");
      expect(Date.now() - started).toBeLessThan(5000);
    }, 10_000);

    it.each([Number.NaN, -1, 10, Number.POSITIVE_INFINITY])(
      "maxRedirects %s keeps at most 3 hops",
      async (maxRedirects) => {
        // Redirects six times, then serves an image: a loader without the
        // 3-hop limit returns "ok" here instead of looping forever.
        let calls = 0;
        const fetchImpl = vi.fn(async () =>
          ++calls <= 6
            ? new Response(null, { status: 302, headers: { location: "/again" } })
            : new Response(PNG_1PX),
        ) as unknown as typeof fetch;
        const result = await loadLogo("https://cdn.example.com/x", {
          isSafe: allowAll,
          maxRedirects,
          fetchImpl,
        });
        expect(result.outcome).toBe("blocked");
        expect(fetchImpl).toHaveBeenCalledTimes(4);
      },
    );
  });

  it("logs the outcome and host only, never the path or query", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await loadLogo("https://cdn.example.com/private/logo.png?token=s3cr3t", {
      isSafe: allowAll,
      fetchImpl: respond(null, { status: 500 }),
    });
    expect(warn).toHaveBeenCalledWith("[document-logo] unavailable host=cdn.example.com");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("s3cr3t");
  });
});

describe("loadLogo against a real server that never answers", () => {
  let server: http.Server;
  let url: string;
  const sockets = new Set<import("node:net").Socket>();

  beforeAll(async () => {
    server = http.createServer(() => {
      // Accept the request and never write a byte back.
    });
    server.on("connection", (socket) => sockets.add(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/logo.png`;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("gives up at the deadline with the real fetch", async () => {
    const started = Date.now();
    const result = await loadLogo(url, { isSafe: allowAll, timeoutMs: 300 });
    expect(result.outcome).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("embedLogo", () => {
  it("embeds a PNG and returns null for anything not ok", async () => {
    const doc = await PDFDocument.create();
    const image = await embedLogo(doc, {
      outcome: "ok",
      kind: "png",
      bytes: new Uint8Array(PNG_1PX),
    });
    expect(image?.width).toBe(1);
    expect(await embedLogo(doc, { outcome: "timeout", kind: null, bytes: null })).toBeNull();
  });

  it("returns null when the bytes carry a signature but are not a valid image", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const doc = await PDFDocument.create();
    expect(await embedLogo(doc, { outcome: "ok", kind: "jpg", bytes: JPEG_HEAD })).toBeNull();
  });
});
