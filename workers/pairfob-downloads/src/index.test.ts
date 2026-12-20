import { expect, test } from "bun:test";
import worker from "./index";

const env = (status = 200) => ({ ASSETS: { fetch: async () => new Response("asset", { status }) } });
const manifestEnv = (manifest: unknown, status = 200) => ({
  ASSETS: {
    fetch: async (req: Request) => new URL(req.url).pathname === "/android/beta/latest.json"
      ? new Response(JSON.stringify(manifest), { status })
      : new Response("asset", { status: 200 }),
  },
});
const request = (path: string, origin?: string) => new Request(`https://dl.pairfob.com${path}`, {
  headers: origin ? { Origin: origin } : {},
});

test("manifests never cache and only grant CORS to the bundled app", async () => {
  for (const origin of ["https://localhost", "https://untrusted.example", undefined]) {
    const response = await worker.fetch(request("/android/beta/latest.json", origin), env());
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin === "https://localhost" ? origin : null);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  }
});

test("only successful APK responses are immutable", async () => {
  for (const status of [200, 404, 500]) {
    const response = await worker.fetch(request("/android/beta/pairfob-1.0.0-beta.13-13.apk"), env(status));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe(status === 200
      ? "public, max-age=31536000, immutable" : "no-store");
    expect(response.headers.get("Content-Type")).toBe("application/vnd.android.package-archive");
  }
});

test("latest.apk redirects to the manifest's versioned APK without caching", async () => {
  const response = await worker.fetch(
    request("/android/beta/latest.apk"),
    manifestEnv({ url: "/android/beta/pairfob-1.0.0-beta.14-14.apk" }),
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe("/android/beta/pairfob-1.0.0-beta.14-14.apk");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
});

test("latest.apk fails closed on a missing or invalid manifest", async () => {
  for (const manifest of [
    {},
    { url: "https://evil.example/pairfob.apk" },
    { url: "/android/beta/latest.apk" },
    { url: "/android/beta/pairfob.zip" },
    { url: "/android/beta/../pairfob.apk" },
  ]) {
    const response = await worker.fetch(request("/android/beta/latest.apk"), manifestEnv(manifest));
    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  const missing = await worker.fetch(request("/android/beta/latest.apk"), manifestEnv({}, 404));
  expect(missing.status).toBe(502);
});

test("preflight grants only the app origin, reflects cache headers, and does not read assets", async () => {
  const noAssets = { ASSETS: { fetch: async () => { throw new Error("unexpected asset request"); } } };
  const response = await worker.fetch(new Request("https://dl.pairfob.com/android/beta/latest.json", {
    method: "OPTIONS",
    headers: {
      Origin: "https://localhost",
      "Access-Control-Request-Headers": "cache-control, pragma, x-evil",
    },
  }), noAssets);
  expect(response.status).toBe(204);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
  expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
  expect(response.headers.get("Access-Control-Allow-Headers")).toBe("cache-control, pragma");
  expect(response.headers.get("Vary")).toBe("Origin, Access-Control-Request-Headers");

  const untrusted = await worker.fetch(new Request("https://dl.pairfob.com/android/beta/latest.json", {
    method: "OPTIONS",
    headers: { Origin: "https://untrusted.example" },
  }), noAssets);
  expect(untrusted.status).toBe(204);
  expect(untrusted.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(untrusted.headers.get("Access-Control-Allow-Methods")).toBeNull();
  expect(untrusted.headers.get("Vary")).toBe("Origin");
});

test("non-GET/HEAD requests are rejected with 405 before reading assets", async () => {
  const noAssets = { ASSETS: { fetch: async () => { throw new Error("unexpected asset request"); } } };
  for (const path of ["/android/beta/latest.json", "/android/beta/latest.apk", "/android/beta/pairfob-1.0.0-beta.14-14.apk"]) {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await worker.fetch(new Request(`https://dl.pairfob.com${path}`, { method }), noAssets);
      expect(response.status).toBe(405);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  }
});
