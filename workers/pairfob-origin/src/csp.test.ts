import { describe, expect, test } from "bun:test";
import { handleFetch } from "./worker.ts";
import { testEnv } from "./testutil/make-room.ts";

const REMOTE_CHALLENGE = "https://challenges.cloudflare.com";

// The two approved xterm style insertions (native xterm-csp-review-0432):
// the empty Viewport style element and the exact 267-byte scrollbar slider CSS.
const XTERM_STYLE = [
  "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
  "'sha256-JVKkopR5uGguAsHA+8LKNHePLgO6ntgrlxTcOIvoM4w='",
] as const;

function assets(): Fetcher {
  return {
    fetch: async () => new Response("<!doctype html><title>x</title>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  } as unknown as Fetcher;
}

async function cspOf(path: string): Promise<string> {
  const res = await handleFetch(new Request("https://pairfob.com" + path), testEnv({ assets: assets() }));
  return res.headers.get("Content-Security-Policy") ?? "";
}

describe("static content security policy", () => {
  test("the landing document keeps a strict self-only script policy and no blob/hash media", async () => {
    for (const path of ["/", "/index.html", "/zh", "/zh/", "/zh/index.html"]) {
      const csp = await cspOf(path);
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain(REMOTE_CHALLENGE);
      expect(csp).not.toContain("frame-src");
      expect(csp).not.toContain("wasm-unsafe-eval");
      // Marketing is unchanged: no blob object-URL media and no xterm hashes.
      expect(csp).not.toContain("blob:");
      expect(csp).not.toContain("media-src");
      expect(csp).not.toContain("sha256-");
    }
  });

  test("the PWA and its assets keep the default-deny CSP plus blob media and the two xterm style hashes", async () => {
    for (const path of ["/pair", "/pair/", "/pair.html", "/pair/workspace/root", "/demo", "/demo/", "/demo.html", "/assets/index.js", "/sw.js"]) {
      const csp = await cspOf(path);
      expect(csp).not.toContain(REMOTE_CHALLENGE);
      expect(csp).toContain("default-src 'self'");
      // Real workspace image/audio/video object URLs render under the PWA only.
      expect(csp).toContain("img-src 'self' data: blob:");
      expect(csp).toContain("media-src blob:");
      // Media and local decoder workers stay confined to the PWA; network access stays self-only.
      expect(csp).toContain("connect-src 'self'");
      expect(csp).not.toContain("connect-src 'self' blob:");
      expect(csp).not.toContain("*");
      expect(csp).toContain("object-src 'none'");
      // Script stays exactly the app policy: the standalone inline-eval token is
      // absent while the legitimately approved wasm-unsafe-eval remains.
      expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("'unsafe-hashes'");
      // style-src is the exact approved xterm surface: self + Google Fonts + the
      // two hashes, and nothing else hash-shaped.
      expect(csp).toContain("style-src 'self' https://fonts.googleapis.com");
      for (const hash of XTERM_STYLE) expect(csp).toContain(hash);
      expect(csp.match(/sha256-/g) ?? []).toHaveLength(2);
    }
  });

  test("only the pairing documents admit the QR decoder's bundled blob worker", async () => {
    for (const path of ["/pair", "/pair/", "/pair.html"]) {
      const csp = await cspOf(path);
      expect(csp.split(";").map(rule => rule.trim())).toContain("worker-src 'self' blob:");
      expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
      expect(csp).toContain("connect-src 'self';");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("'unsafe-eval'");
    }
    for (const path of ["/", "/zh", "/doc", "/pair/workspace/root", "/demo", "/demo/", "/demo.html", "/sw.js", "/assets/qr-scanner-worker.js"]) {
      const csp = await cspOf(path);
      expect(csp.split(";").map(rule => rule.trim())).toContain("worker-src 'self'");
      // Blob media is independent of permission to start blob workers.
    }
  });

  test("docs use the same no-Wasm script policy as the landing page and no blob/hash media", async () => {
    for (const path of ["/doc", "/doc/", "/doc/start", "/doc/zh"]) {
      const csp = await cspOf(path);
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("wasm-unsafe-eval");
      expect(csp).not.toContain("blob:");
      expect(csp).not.toContain("media-src");
      expect(csp).not.toContain("sha256-");
    }
  });

  test("only the pairing shell can start the bundled QR decoder as a blob worker", async () => {
    for (const path of ["/pair", "/pair/", "/pair.html"]) {
      const directives = (await cspOf(path)).split("; ");
      expect(directives).toContain("worker-src 'self' blob:");
      expect(directives).toContain("script-src 'self' 'wasm-unsafe-eval'");
    }
    for (const path of ["/", "/doc", "/assets/index.js", "/sw.js", "/api/config"]) {
      expect((await cspOf(path)).split("; ")).toContain("worker-src 'self'");
    }
  });

  test("static HTML is framed-off and tagged with the build", async () => {
    for (const path of ["/", "/pair", "/doc"]) {
      const res = await handleFetch(new Request("https://pairfob.com" + path), testEnv({ assets: assets() }));
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("X-Pairfob-Build")).toBeTruthy();
      expect(res.headers.get("Content-Security-Policy")).not.toContain("'unsafe-inline'");
      expect(res.headers.get("Cache-Control")).toContain("no-transform");
    }
  });

  test("blob object-URL media is served only on the pair document, never on marketing or docs", async () => {
    const provided = await cspOf("/pair/workspace/root/deep");
    expect(provided).toContain("img-src 'self' data: blob:");
    expect(provided).toContain("media-src blob:");
    for (const path of ["/", "/zh", "/doc", "/doc/start"]) {
      const csp = await cspOf(path);
      expect(csp).not.toContain("blob:");
      expect(csp).not.toContain("media-src");
      expect(csp).toContain("script-src 'self'");
    }
  });

  test("JSON routes never widen the policy", async () => {
    for (const path of ["/api/config", "/v2/health", "/v2/enroll", "/v2/events"]) {
      expect(await cspOf(path)).not.toContain(REMOTE_CHALLENGE);
    }
  });
});
test('only the fixed preview runner allows network/scripts and stays sandboxed top-level', async () => {
  const response = await handleFetch(new Request('https://pairfob.com/preview/runner.html'), testEnv({ assets: assets() }));
  const csp = response.headers.get('Content-Security-Policy')!;
  expect(csp).toContain("script-src https: http: data: blob: 'unsafe-inline'");
  expect(csp).toContain('connect-src https: http: wss: ws:');
  expect(csp).toContain('sandbox allow-scripts allow-forms allow-downloads allow-popups;');
  expect(csp).not.toContain('allow-same-origin');
  expect(csp).not.toContain('allow-top-navigation');
  expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  for (const path of ['/preview/other.html', '/preview/runner.html/extra', '/pair', '/api/config']) expect(await cspOf(path)).not.toContain("'unsafe-inline'");
  expect(await cspOf('/pair')).toContain("frame-src 'self'");
});
