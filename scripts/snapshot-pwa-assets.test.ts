import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotPwaAssets } from "./snapshot-pwa-assets";

// A tiny hosted build. The QA fixtures chunk quotes a bare file name inside a
// constructor and a binary blob carries arbitrary bytes, so the crawler has to
// tell a real hashed asset from a string that merely looks like one.
const files: Record<string, { body: string; type: string }> = {
  "app-abcdefgh.js": {
    type: "application/javascript",
    body: `import "./fixtures-CgRcmhlj.js";const f=new File([new Uint8Array(4)],"error-screenshot.png",{type:"image/png"});`,
  },
  "fixtures-CgRcmhlj.js": { type: "application/javascript", body: `console.log("fixtures");` },
  "startup-12345678.css": { type: "text/css", body: `body{background:url(./bg-87654321.png)}` },
  "bg-87654321.png": { type: "image/png", body: "\x89PNG\x00\xff quoted 'not-an-asset-12345678.js' bytes" },
};

const html = `<link rel="stylesheet" href="/assets/startup-12345678.css"><script type="module" src="/assets/app-abcdefgh.js"></script>`;
const history = { schema: 1, generations: [{ id: "a".repeat(16), files: ["old-generation-12345678.js"] }] };

function request(path: string, body: string, type: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": type } });
}

test("a quoted file name in a chunk is not fetched; a blob's bytes are not scanned", async () => {
  const destination = await mkdtemp(join(tmpdir(), "pairfob-snapshot-"));
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    requested.push(pathname);
    if (pathname === "/pair") return request(pathname, html, "text/html");
    if (pathname === "/assets/releases.json") return request(pathname, JSON.stringify(history), "application/json");
    const file = pathname.slice("/assets/".length);
    if (files[file]) return request(pathname, files[file].body, files[file].type);
    if (file === "old-generation-12345678.js") return request(pathname, "old", "application/javascript");
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  try {
    await snapshotPwaAssets("https://relay.test", destination);
    expect(requested).not.toContain("/assets/error-screenshot.png");
    expect(requested).not.toContain("/assets/not-an-asset-12345678.js");
    // The crawler still follows real imports, CSS references and retained
    // generations, and it writes every one of them into the snapshot.
    expect(requested).toContain("/assets/fixtures-CgRcmhlj.js");
    expect(requested).toContain("/assets/bg-87654321.png");
    expect(requested).toContain("/assets/old-generation-12345678.js");
    expect(await readFile(join(destination, "assets/app-abcdefgh.js"), "utf8")).toBe(files["app-abcdefgh.js"].body);
    const snapshot = JSON.parse(await readFile(join(destination, "snapshot.json"), "utf8"));
    expect(Object.keys(snapshot.files).sort()).toEqual(["app-abcdefgh.js", "bg-87654321.png", "fixtures-CgRcmhlj.js", "old-generation-12345678.js", "startup-12345678.css"]);
  } finally {
    globalThis.fetch = original;
    await rm(destination, { recursive: true, force: true });
  }
});

test("a referenced asset that the host really lacks still fails the snapshot", async () => {
  const destination = await mkdtemp(join(tmpdir(), "pairfob-snapshot-"));
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    if (pathname === "/pair") return request(pathname, `<script src="/assets/missing-asset-87654321.js"></script>`, "text/html");
    if (pathname === "/assets/releases.json") return new Response("missing", { status: 404 });
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  try {
    await expect(snapshotPwaAssets("https://relay.test", destination)).rejects.toThrow("missing-asset-87654321.js");
  } finally {
    globalThis.fetch = original;
    await rm(destination, { recursive: true, force: true });
  }
});
