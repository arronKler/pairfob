import { expect, test } from "bun:test";
import { handleFetch } from "./worker";
import { testEnv } from "./testutil/make-room";

test("only successful hashed static files receive immutable caching", async () => {
  for (const [path, status, contentType, immutable] of [
    ["/assets/index-Bh3-XL1N.js", 200, "text/javascript", true],
    ["/assets/pwa-assets-1656704f509b6663.json", 200, "application/json", true],
    ["/assets/index-Bq1RtsGh.css", 200, "text/css", true],
    ["/assets/index.js", 200, "text/javascript", false],
    ["/assets/index-missing0.js", 404, "text/plain", false],
    ["/assets/index-fallback.js", 200, "text/html", false],
    ["/doc/assets/cli.md.CaYbrx58.lean.js", 200, "text/javascript", true],
    ["/doc/assets/chunks/@localSearchIndexzh.Dofsf28r.js", 200, "text/javascript", true],
    ["/doc/assets/style.xOCtkl4b.css", 200, "text/css", true],
    ["/doc/assets/inline-La1r0VSk0P.js", 200, "text/javascript", true],
    ["/doc/assets/inter-italic-latin-ext.CN1xVJS-.woff2", 200, "font/woff2", true],
    ["/doc/assets/style.css", 200, "text/css", false],
    ["/doc/assets/app.B5oc6XNj.js", 404, "text/javascript", false],
    ["/doc/assets/app.B5oc6XNj.js", 200, "text/html", false],
    ["/assets/releases.json", 200, "application/json", false],
    ["/sw.js", 200, "text/javascript", false],
  ] as const) {
    const env = testEnv({ assets: { fetch: async () => new Response("body", { status, headers: { "Content-Type": contentType } }) } as Fetcher });
    const response = await handleFetch(new Request("https://pairfob.com" + path), env);
    expect(response.headers.get("Cache-Control")?.includes("immutable") ?? false, path).toBe(immutable);
  }
});

test("stable product icons have a bounded TTL without caching error pages or the manifest", async () => {
  for (const [path, status, type, cache] of [
    ["/icon.svg", 200, "image/svg+xml", true],
    ["/icon-maskable-512.png", 200, "image/png", true],
    ["/apple-touch-icon.png", 200, "image/png", true],
    ["/icon.svg", 404, "image/svg+xml", false],
    ["/icon.svg", 200, "text/html", false],
    ["/manifest.webmanifest", 200, "application/manifest+json", false],
  ] as const) {
    const assets = { fetch: async () => new Response("{}", { status, headers: { "Content-Type": type } }) };
    const res = await handleFetch(new Request("https://pairfob.com" + path), testEnv({ assets }));
    expect(res.headers.get("Cache-Control")?.includes("max-age=3600") ?? false).toBe(cache);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  }
});
