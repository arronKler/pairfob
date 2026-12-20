import { PREVIEW_HEADERS, PREVIEW_PATH } from "./preview-policy";
import { handleAdmin } from "./admin.ts";
import { appCorsHeaders, appPreflight, hasAppOrigin, isAllowedClientOrigin, withCors } from "./app-origin.ts";
import { CSP_PAIR, CSP_SITE, DAEMON_ID_RE, PROTOCOL, SUBPROTOCOL } from "./constants.ts";
import { handleEnroll } from "./enroll.ts";
import { handleEvents, observeDocument } from "./events.ts";
import { isLiveDaemon } from "./d1.ts";
import type { Env } from "./env.ts";
import {
  applySecurityHeaders,
  buildOf,
  clientIP,
  errorJson,
  isSameHostOrigin,
  jsonResponse,
  noStore,
  offeredSubprotocol,
  unpairedJson,
  wantsUpgrade,
  withSecurity,
} from "./http.ts";
import { allowSessionIP, allowTicketUpgradeIP } from "./limits.ts";
import { daemonUpgrade } from "./daemon-heartbeat.ts";
import { Typ } from "./envelope.ts";
import { observeError, observeRelayFrame, observeUpgrade } from "./metrics.ts";
import { handlePairIntent } from "./pair-intent.ts";
import { handleRekey } from "./rekey.ts";

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Pairfob</title><h1>Pairfob</h1><p>Hosted origin. Production packs pwa/dist into the Worker's assets.</p>`;

type IceServerConfig = { urls: string | string[] };

// Public /api/config may return unauthenticated STUN endpoints only. Static
// TURN credentials in Worker vars are never exposed on an unauthenticated path.
const STUN_URL_RE = /^stuns?:[^/\s?#]+$/i;
const TURN_URL_RE = /^turns?:[^\s]+$/i;

function parseIceServersEnv(raw: string | undefined): IceServerConfig[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const out: IceServerConfig[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if (record.username !== undefined && typeof record.username !== "string") return undefined;
    if (record.credential !== undefined && typeof record.credential !== "string") return undefined;
    let urlList: string[];
    let isList = false;
    if (typeof record.urls === "string") {
      const trimmed = record.urls.trim();
      if (!trimmed) return undefined;
      urlList = [trimmed];
    } else if (Array.isArray(record.urls) && record.urls.length > 0) {
      isList = true;
      urlList = [];
      for (const u of record.urls) {
        if (typeof u !== "string" || !u.trim()) return undefined;
        urlList.push(u.trim());
      }
    } else {
      return undefined;
    }
    let hasTurn = false;
    for (const u of urlList) {
      if (STUN_URL_RE.test(u)) continue;
      if (TURN_URL_RE.test(u)) {
        hasTurn = true;
        continue;
      }
      return undefined;
    }
    if (hasTurn || record.username !== undefined || record.credential !== undefined) {
      continue;
    }
    out.push({ urls: isList ? urlList : urlList[0] });
  }
  return out.length > 0 ? out : undefined;
}

/** Public paths the native shell reads cross-origin. */
const APP_CORS_PATHS = new Set([
  "/api/config",
  "/v2/pair-intent",
  "/v2/events",
  "/dl/VERSION",
  "/dl/android/beta/latest.json",
]);

/** Static assets that carry app CORS headers when read from the native shell. */
const APP_CORS_ASSETS = new Set(["/dl/VERSION", "/dl/android/beta/latest.json"]);

export async function handleFetch(req: Request, env: Env): Promise<Response> {
  const build = buildOf(env);
  const url = new URL(req.url);
  const path = url.pathname;

  // App preflights only. Same-host OPTIONS keeps its previous non-CORS path.
  if (req.method === "OPTIONS" && APP_CORS_PATHS.has(path) && hasAppOrigin(req, env)) {
    return appPreflight(req, env);
  }

  const apex = apexRedirect(url, req.method, path);
  if (apex) return apex;

  const legacy = legacyEnRedirect(req.method, path);
  if (legacy) return legacy;

  if (path === "/v1/ws") {
    return errorJson(build, 426, "unbound", { "Sec-WebSocket-Protocol": SUBPROTOCOL });
  }

  if (path === "/v2/health" && req.method === "GET") {
    return jsonResponse(build, 200, { ok: true, protocol: PROTOCOL });
  }

  if (path === "/api/config" && req.method === "GET") {
    const iceServers = parseIceServersEnv(env.ICE_SERVERS);
    const body: { protocol: number; build: string; p2p: boolean; ice_servers?: IceServerConfig[] } = {
      protocol: PROTOCOL,
      build,
      p2p: env.P2P_OPEN === "1",
    };
    if (iceServers) body.ice_servers = iceServers;
    return jsonResponse(build, 200, body, { ...noStore(), ...appCorsHeaders(req, env) });
  }

  if (path === "/v2/enroll") return handleEnroll(req, env);
  if (path === "/v2/rekey") return handleRekey(req, env);
  if (path === "/v2/pair-intent") return handlePairIntent(req, env);
  if (path === "/v2/events") return handleEvents(req, env);
  if (path === "/v2/grants") return errorJson(build, 404, "unbound", noStore());

  if (path === "/v2/ws") return routeWs(req, env, url, build);

  if (path.startsWith("/v2/admin/")) {
    const admin = await handleAdmin(req, env);
    if (admin) return admin;
  }

  // A live download stream is produced by the app's service worker from P2P
  // bytes. If the request reaches the origin the worker is not controlling the
  // page; never hand the app shell back as a file.
  if (path.includes("/__pairfob_download__/")) {
    const headers = new Headers(noStore());
    applySecurityHeaders(headers, build);
    return new Response("download stream unavailable", { status: 404, headers });
  }

  // Neither the public pack nor the self-hosted relay serves repository
  // metadata, server configuration or PHP. Avoid an Assets lookup for probes.
  if (/^\/(?:\.(?:env|git|svn|aws|ssh|vscode|idea)(?:[./]|$)|node_modules\/|wp-(?:admin|content|includes)\/|cgi-bin\/)|\.php(?:\/|$)/i.test(path)) {
    const headers = new Headers(noStore());
    applySecurityHeaders(headers, build);
    return new Response(null, { status: 404, headers });
  }

  const response = await staticOrPlaceholder(req, env, url, build);
  if (APP_CORS_ASSETS.has(path)) return withCors(response, appCorsHeaders(req, env));
  return response;
}

/**
 * `www` and the apex are both custom domains, which is duplicate content for
 * crawlers. Only readable pages are redirected: a WebSocket handshake cannot
 * follow one, and a redirected enroll would resend credentials to a second host.
 */
function apexRedirect(url: URL, method: string, path: string): Response | null {
  if (url.hostname !== "www.pairfob.com") return null;
  if (method !== "GET" && method !== "HEAD") return null;
  if (path.startsWith("/v1/") || path.startsWith("/v2/") || path.startsWith("/api/")) return null;
  const target = new URL(url.toString());
  target.hostname = "pairfob.com";
  return movedTo(target.toString());
}

/**
 * English used to live under /en while Chinese held the bare path. The two
 * swapped, so the retired URLs must not 404 for anything already linking them.
 */
function legacyEnRedirect(method: string, path: string): Response | null {
  if (method !== "GET" && method !== "HEAD") return null;
  if (path === "/en" || path === "/en/" || path === "/en/index.html") return movedTo("/");
  if (path === "/doc/en" || path === "/doc/en/") return movedTo("/doc/");
  if (path.startsWith("/doc/en/")) return movedTo("/doc/" + path.slice("/doc/en/".length));
  return null;
}

function movedTo(location: string): Response {
  return new Response(null, {
    status: 301,
    headers: { Location: location, "Cache-Control": "max-age=3600" },
  });
}

async function routeWs(req: Request, env: Env, url: URL, build: string): Promise<Response> {
  if (url.searchParams.has("pair_loc")) {
    observeError(env, "unpaired");
    return unpairedJson(build, noStore());
  }

  if (req.method !== "GET") {
    return errorJson(build, 405, "bad_token", noStore());
  }

  if (!wantsUpgrade(req)) {
    return errorJson(build, 426, "unbound", { ...noStore(), "Sec-WebSocket-Protocol": SUBPROTOCOL });
  }

  if (!offeredSubprotocol(req, SUBPROTOCOL)) {
    return errorJson(build, 426, "unbound", { "Sec-WebSocket-Protocol": SUBPROTOCOL });
  }

  const role = url.searchParams.get("role") || "";
  const daemonId = url.searchParams.get("daemon_id") || "";
  if (role !== "daemon" && role !== "client") {
    return errorJson(build, 400, "bad_token", noStore());
  }
  if (!daemonId) return errorJson(build, 400, "bad_token", noStore());
  if (!DAEMON_ID_RE.test(daemonId)) return errorJson(build, 400, "bad_token", noStore());

  if (role === "client") {
    if (!isAllowedClientOrigin(req, env)) {
      return errorJson(build, 403, "forbidden", noStore());
    }
  } else if (!isSameHostOrigin(req)) {
    return errorJson(build, 403, "forbidden", noStore());
  }

  // Enforce per-IP upgrade budgets before D1/DO access so floods with bogus
  // daemon_id or arbitrary pair_ticket= values cannot wake storage. Daemons and
  // ticketless clients share the session budget; ticket-bearing upgrades use a
  // separate per-IP budget so daemon reconnects do not starve pairing.
  const ticket = url.searchParams.get("pair_ticket");
  const ticketlessClient = role === "client" && (ticket === null || ticket === "");
  const ip = clientIP(req);
  const allowed = role === "daemon" || ticketlessClient
    ? allowSessionIP(ip, Date.now())
    : allowTicketUpgradeIP(ip, Date.now());
  if (!allowed) {
    observeError(env, "rate_limited", daemonId);
    return errorJson(build, 429, "rate_limited", noStore());
  }

  if (!await isLiveDaemon(env.DB, daemonId)) {
    return errorJson(build, 400, "bad_token", noStore());
  }

  const stub = env.DAEMON_ROOM.get(env.DAEMON_ROOM.idFromName(daemonId));
  const res = await stub.fetch(req);
  if (res.status === 101) {
    observeUpgrade(env, role, daemonId);
    if (role === "daemon") {
      return daemonUpgrade(res, req.signal, bytes => observeRelayFrame(env, "edge_daemon", Typ.PING, bytes, daemonId));
    }
    return res;
  }
  return withSecurity(build, res);
}

function requestLang(req: Request): "en" | "zh" {
  const cookie = req.headers.get("Cookie") || "";
  const stored = cookie.match(/(?:^|;\s*)pairfob_lang=(en|zh)(?:;|$)/);
  if (stored) return stored[1] as "en" | "zh";
  const accept = (req.headers.get("Accept-Language") || "").toLowerCase();
  const zh = accept.search(/\bzh\b/);
  const en = accept.search(/\ben\b/);
  if (zh >= 0 && (en < 0 || zh < en)) return "zh";
  return "en";
}

async function localizeManifest(req: Request, res: Response): Promise<Response> {
  if (!res.ok) return res;
  let data: { description?: string };
  try {
    data = await res.json() as { description?: string };
  } catch {
    return res;
  }
  data.description = requestLang(req) === "zh"
    ? "安全地从手机控制电脑上的 agent"
    : "Control agents on your computer from your phone.";
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "application/manifest+json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status: 200, headers });
}

async function staticOrPlaceholder(req: Request, env: Env, url: URL, build: string): Promise<Response> {
  if (env.ASSETS) {
    let assetReq = req;
    if (url.pathname === PREVIEW_PATH) {
      assetReq = new Request(new URL("/preview-runner.asset", url.origin), req);
    } else if (isPairAppPath(url.pathname)) {
      // HTML asset normalization redirects /pair/index.html back to /pair.
      // Fetch an opaque asset name so the Worker, not Assets, owns the public
      // canonical route and cannot create a self-redirect.
      assetReq = new Request(new URL("/pair-shell.asset", url.origin), req);
    } else if (isDemoAppPath(url.pathname)) {
      assetReq = new Request(new URL("/demo-shell.asset", url.origin), req);
    } else if (isAltMarketingPath(url.pathname)) {
      // Same trap: /index.html canonicalizes to `/`, which would bounce /zh.
      assetReq = new Request(new URL("/zh-shell.asset", url.origin), req);
    }
    const res = await followDocAsset(env.ASSETS, req, url, await env.ASSETS.fetch(assetReq));
    const localized = url.pathname === "/manifest.webmanifest" ? await localizeManifest(req, res) : res;
    const type = localized.headers.get("Content-Type");
    observeDocument(env, req.method, url.pathname, res.status, type);
    return withSecurity(build, localized, staticAssetHeaders(url.pathname, localized.ok, type));
  }
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  applySecurityHeaders(headers, build);
  return new Response(PLACEHOLDER, { status: 200, headers });
}

/** English owns the bare path; Chinese is served from the same document at /zh. */
function isAltMarketingPath(path: string): boolean {
  return path === "/zh" || path === "/zh/" || path === "/zh/index.html";
}

function isPairAppPath(path: string): boolean {
  return path === "/pair" || path === "/pair/" || path === "/pair.html";
}

function isDemoAppPath(path: string): boolean {
  return path === "/demo" || path === "/demo/" || path === "/demo.html";
}

function isMarketingDocument(path: string): boolean {
  return path === "/" || path === "/index.html" || isAltMarketingPath(path);
}

function isDocPath(path: string): boolean {
  return path === "/doc" || path.startsWith("/doc/");
}

/**
 * VitePress is mounted at `/doc/`. `drop-trailing-slash` 307s `/doc/` and
 * `/doc/zh/` to the slashless folder URL, so the homepage Docs link never
 * lands on the docs page. Follow that hop internally and keep the public URL.
 */
async function followDocAsset(assets: Fetcher, req: Request, url: URL, res: Response): Promise<Response> {
  if (!isDocPath(url.pathname) || res.status < 300 || res.status >= 400) return res;
  const location = res.headers.get("Location");
  if (!location) return res;
  let next: URL;
  try {
    next = new URL(location, url);
  } catch {
    return res;
  }
  if (next.origin !== url.origin || !isDocPath(next.pathname) || next.href === url.href) return res;
  const followed = await assets.fetch(
    new Request(next, { method: req.method, headers: req.headers, redirect: "manual" }),
  );
  if (followed.status >= 300 && followed.status < 400) return res;
  return followed;
}

function staticAssetHeaders(path: string, ok: boolean, contentType: string | null): Record<string, string> | undefined {
  if (!ok) return undefined;
  if (path === PREVIEW_PATH) return PREVIEW_HEADERS;
  if (isPairAppPath(path)) {
    // qr-scanner's fallback decoder starts a blob Worker in this document.
    return {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "Content-Security-Policy": CSP_PAIR,
    };
  }
  if (isDemoAppPath(path)) {
    return { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-transform" };
  }
  // Build-generated, content-addressed assets can be reused across reloads.
  // Never make an HTML fallback or an unsuccessful response immutable.
  if (/^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.(?:js|css|json|wasm|png|svg|webp|woff2?)$/.test(path)
    && contentType && !contentType.toLowerCase().includes("text/html")) {
    return { "Cache-Control": "public, max-age=31536000, immutable" };
  }
  // Reusing the stable icon URLs for an hour avoids a conditional request
  // on every visit. Leave release channels, the manifest and sw.js alone.
  if (/^\/(?:icon\.svg|icon-(?:maskable-)?(?:192|512)\.png|apple-touch-icon\.png)$/.test(path)
    && contentType?.toLowerCase().startsWith("image/")) {
    return { "Cache-Control": "public, max-age=3600, must-revalidate" };
  }
  // Marketing and docs have no Wasm; `/pair` keeps the PWA-specific policy above.
  if (isMarketingDocument(path) || isDocPath(path)) {
    const headers: Record<string, string> = { "Content-Security-Policy": CSP_SITE };
    if (isAltMarketingPath(path)) headers["Content-Type"] = "text/html; charset=utf-8";
    if (isMarketingDocument(path) || contentType?.toLowerCase().includes("text/html")) {
      // Keep Cloudflare Web Analytics from injecting a third-party beacon that
      // conflicts with Pairfob's self-only CSP and no-telemetry contract.
      headers["Cache-Control"] = "public, max-age=0, must-revalidate, no-transform";
    } else if (contentType && /^\/doc\/assets\/(?:chunks\/)?(?:[@A-Za-z0-9_.-]+\.[A-Za-z0-9_-]{8}(?:\.lean)?\.(?:css|js|woff2)|inline-[A-Za-z0-9_-]{10}\.js)$/.test(path)) {
      // VitePress names both normal and lean chunks with their build hash.
      headers["Cache-Control"] = "public, max-age=31536000, immutable";
    }
    return headers;
  }
  if (path === "/manifest.webmanifest") {
    return { "Content-Type": "application/manifest+json", "Cache-Control": "no-store" };
  }
  if (path === "/install.sh") {
    return { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "max-age=300" };
  }
  if (path === "/llms.txt") {
    return { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" };
  }
  if (path === "/dl/VERSION" || path === "/dl/SHA256SUMS") {
    return { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" };
  }
  if (path === "/dl/android/beta/latest.json") {
    return { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  }
  if (/^\/dl\/android\/beta\/[A-Za-z0-9._-]+\.apk$/.test(path)) {
    return { "Content-Type": "application/vnd.android.package-archive", "Cache-Control": "public, max-age=31536000, immutable" };
  }
  if (path.startsWith("/dl/")) {
    return { "Cache-Control": "public, max-age=3600" };
  }
  return undefined;
}
