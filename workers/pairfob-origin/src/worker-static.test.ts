import { describe, expect, test } from "bun:test";
import { handleFetch } from "./worker.ts";
import { testEnv } from "./testutil/make-room.ts";

function assets(files: Record<string, string>, normalizeHTML = false): Fetcher {
  return {
    fetch(input: RequestInfo | URL) {
      const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      const path = new URL(url, "https://pairfob.com").pathname;
      if (normalizeHTML && path.endsWith("/index.html")) {
        return Promise.resolve(Response.redirect("https://pairfob.com" + path.slice(0, -"/index.html".length), 307));
      }
      // Cloudflare's asset binding resolves a directory to its index.html.
      const body = files[path] ?? (path.endsWith("/") ? files[path + "index.html"] : undefined);
      if (body === undefined) return Promise.resolve(new Response("missing", { status: 404 }));
      return Promise.resolve(new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
    },
  };
}

describe("worker static overlay", () => {
  test("GET /pair bypasses HTML normalization and serves the opaque PWA shell", async () => {
    const env = testEnv({
      assets: assets({
        "/index.html": "<h1>marketing</h1>",
        "/pair-shell.asset": "<main id=\"app\"></main>",
      }, true),
    });
    for (const path of ["/pair", "/pair/", "/pair.html"]) {
      const res = await handleFetch(new Request("https://pairfob.com" + path), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(await res.text()).toContain('id="app"');
    }
  });

  test("GET /demo bypasses HTML normalization and serves the opaque demo shell", async () => {
    const env = testEnv({
      assets: assets({
        "/index.html": "<h1>marketing</h1>",
        "/demo-shell.asset": "<main id=\"app\"></main><script src=\"/assets/demo.js\"></script>",
      }, true),
    });
    for (const path of ["/demo", "/demo/", "/demo.html"]) {
      const res = await handleFetch(new Request("https://pairfob.com" + path), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(await res.text()).toContain("demo.js");
    }
  });

  test("GET /zh serves the same marketing document as /", async () => {
    const env = testEnv({
      assets: assets({
        "/index.html": "<html lang=\"en\"><h1>Agents that run on your computer</h1></html>",
        "/zh-shell.asset": "<html lang=\"en\"><h1>Agents that run on your computer</h1></html>",
      }, true),
    });
    for (const path of ["/zh", "/zh/", "/zh/index.html"]) {
      const res = await handleFetch(new Request("https://pairfob.com" + path), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Agents that run on your computer");
    }
  });

  test("the retired /en URLs redirect instead of 404ing", async () => {
    const env = testEnv({ assets: assets({ "/index.html": "<html></html>" }) });
    const cases: [string, string][] = [
      ["/en", "/"],
      ["/en/", "/"],
      ["/en/index.html", "/"],
      ["/doc/en", "/doc/"],
      ["/doc/en/", "/doc/"],
      ["/doc/en/start", "/doc/start"],
    ];
    for (const [from, to] of cases) {
      const res = await handleFetch(new Request("https://pairfob.com" + from), env);
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe(to);
    }
  });

  test("GET /doc/ follows the Assets trailing-slash redirect", async () => {
    const env = testEnv({
      assets: {
        fetch(input: RequestInfo | URL) {
          const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
          const path = new URL(url, "https://pairfob.com").pathname;
          if (path === "/doc/" || path === "/doc/zh/") {
            return Promise.resolve(Response.redirect("https://pairfob.com" + path.slice(0, -1), 307));
          }
          if (path === "/doc" || path === "/doc/zh") {
            return Promise.resolve(
              new Response("<!doctype html><title>docs</title>", {
                headers: { "Content-Type": "text/html; charset=utf-8" },
              }),
            );
          }
          return Promise.resolve(new Response("missing", { status: 404 }));
        },
      },
    });
    for (const path of ["/doc/", "/doc/zh/"]) {
      const res = await handleFetch(new Request("https://pairfob.com" + path), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      expect(await res.text()).toContain("<title>docs</title>");
      expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
      expect(res.headers.get("Content-Security-Policy")).not.toContain("wasm-unsafe-eval");
      expect(res.headers.get("Cache-Control")).toContain("no-transform");
    }
  });

  test("GET /install.sh is text/plain", async () => {
    const env = testEnv({
      assets: assets({
        "/install.sh": "#!/bin/sh\necho pairfob\n",
      }),
    });
    const res = await handleFetch(new Request("https://pairfob.com/install.sh"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toContain("pairfob");
  });

  test("GET /llms.txt is UTF-8 text/plain", async () => {
    const env = testEnv({
      assets: assets({
        "/llms.txt": "# Pairfob\n",
      }),
    });
    const res = await handleFetch(new Request("https://pairfob.com/llms.txt"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("# Pairfob\n");
  });

  test("GET /manifest.webmanifest follows the language cookie", async () => {
    const env = testEnv({
      assets: assets({
        "/manifest.webmanifest": JSON.stringify({
          name: "Pairfob",
          description: "Control agents on your computer from your phone.",
        }),
      }),
    });
    const zh = await handleFetch(new Request("https://pairfob.com/manifest.webmanifest", {
      headers: { Cookie: "pairfob_lang=zh" },
    }), env);
    expect(zh.status).toBe(200);
    expect(await zh.json()).toEqual({
      name: "Pairfob",
      description: "安全地从手机控制电脑上的 agent",
    });
    const en = await handleFetch(new Request("https://pairfob.com/manifest.webmanifest", {
      headers: { Cookie: "pairfob_lang=en" },
    }), env);
    expect(await en.json()).toEqual({
      name: "Pairfob",
      description: "Control agents on your computer from your phone.",
    });
  });

  test("retired /v2/grants does not mint a join grant", async () => {
    const res = await handleFetch(
      new Request("https://pairfob.com/v2/grants", {
        method: "POST",
        headers: { Origin: "https://pairfob.com" },
      }),
      testEnv(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: { code: "unbound" } });
  });
});

test('the preview runner bypasses HTML canonicalization with its own response policy', async () => {
  const env = testEnv({ assets: assets({ '/preview-runner.asset': '<title>Pairfob preview</title>' }, true) });
  const res = await handleFetch(new Request('https://pairfob.com/preview/runner.html'), env);
  expect(res.status).toBe(200);
  expect(res.headers.get('Location')).toBeNull();
  expect(res.headers.get('Content-Security-Policy')).toContain('sandbox allow-scripts');
  expect(await res.text()).toContain('Pairfob preview');
});

test("the service-worker download route never falls through to the app shell", async () => {
  const env = testEnv({ assets: assets({ "/index.html": "<html>shell</html>" }) });
  const res = await handleFetch(new Request(`https://pairfob.com/__pairfob_download__/${"a".repeat(32)}`), env);
  expect(res.status).toBe(404);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("X-Pairfob-Build")).toBe("test");
  expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(await res.text()).not.toContain("shell");
});

test("the /pair-scoped download route also never serves the app shell", async () => {
  const env = testEnv({ assets: assets({ "/index.html": "<html>shell</html>" }) });
  const res = await handleFetch(new Request(`https://pairfob.com/pair/__pairfob_download__/${"b".repeat(32)}`), env);
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain("shell");
});

test("non-product probes return a protected 404 without consulting static assets", async () => {
  let reads = 0;
  const env = testEnv({ assets: { fetch: async () => { reads++; return new Response("asset"); } } });
  for (const path of ["/.env", "/.env.local", "/.git/config", "/wp-content/index.php", "/admin.PHP", "/node_modules/pkg"]) {
    const res = await handleFetch(new Request("https://pairfob.com" + path), env);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  }
  expect(reads).toBe(0);
  for (const path of ["/.well-known/assetlinks.json", "/doc/config", "/assets/wp-content.js"]) {
    expect((await handleFetch(new Request("https://pairfob.com" + path), env)).status).toBe(200);
  }
  expect(reads).toBe(3);
});
