/**
 * Daemon and Android downloads share this Worker independently of the relay.
 */
import { daemonDownload } from "./daemon";
import { desktopDownload } from "./desktop";

export interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
}

const APP_ORIGIN = "https://localhost";
const MANIFEST = "/android/beta/latest.json";
const LATEST_APK = "/android/beta/latest.apk";
const APK = /^\/android\/beta\/[A-Za-z0-9._-]+\.apk$/;

function cors(req: Request): Record<string, string> {
  if (req.headers.get("Origin") !== APP_ORIGIN) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": APP_ORIGIN,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };
}

function headers(res: Response, extra: Record<string, string>): Headers {
  const merged = new Headers(res.headers);
  merged.set("X-Content-Type-Options", "nosniff");
  for (const [key, value] of Object.entries(extra)) merged.set(key, value);
  return merged;
}

/** Point the stable link at whatever version the manifest currently names. */
async function latestAPK(env: Env, url: URL): Promise<Response> {
  const manifest = await env.ASSETS.fetch(new Request(new URL(MANIFEST, url)));
  let path: unknown;
  if (manifest.ok) {
    try {
      const data = (await manifest.json()) as { url?: unknown };
      path = data.url;
    } catch {
      /* handled below */
    }
  }
  if (typeof path !== "string" || !APK.test(path) || path === LATEST_APK) {
    return new Response(null, {
      status: 502,
      headers: headers(new Response(null), { "Cache-Control": "no-store" }),
    });
  }
  return new Response(null, {
    status: 302,
    headers: headers(new Response(null), { Location: path, "Cache-Control": "no-store" }),
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.startsWith("/daemon/") || path.startsWith("/dl/") || path === "/install.sh") {
      return daemonDownload(req, env.ASSETS, path);
    }
    if (path.startsWith("/desktop/")) return desktopDownload(req, env.ASSETS, path);
    const metadata = path === MANIFEST || path === "/android/beta/previous.json"
      || /^\/android\/beta\/[A-Za-z0-9._-]+\.apk\.provenance\.json$/.test(path);
    if (!metadata && !APK.test(path)) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    if (req.method === "OPTIONS" && path === MANIFEST) {
      const origin = req.headers.get("Origin");
      const extra: Record<string, string> = {
        "Cache-Control": "no-store",
        Vary: "Origin",
      };
      if (origin === APP_ORIGIN) {
        const requested = (req.headers.get("Access-Control-Request-Headers") || "")
          .toLowerCase()
          .split(",")
          .map((header) => header.trim())
          .filter((header) => header === "cache-control" || header === "pragma");
        extra["Access-Control-Allow-Origin"] = APP_ORIGIN;
        extra["Access-Control-Allow-Credentials"] = "true";
        extra["Access-Control-Allow-Methods"] = "GET, HEAD, OPTIONS";
        extra["Access-Control-Allow-Headers"] = requested.length ? requested.join(", ") : "content-type";
        extra["Access-Control-Max-Age"] = "600";
        extra.Vary = "Origin, Access-Control-Request-Headers";
      }
      return new Response(null, { status: 204, headers: headers(new Response(null), extra) });
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response(null, {
        status: 405,
        headers: headers(new Response(null), {
          Allow: path === MANIFEST ? "GET, HEAD, OPTIONS" : "GET, HEAD",
          "Cache-Control": "no-store",
        }),
      });
    }
    if (path === LATEST_APK) {
      return latestAPK(env, url);
    }
    const res = await env.ASSETS.fetch(req);
    const body = req.method === "HEAD" ? null : res.body;
    if (path === MANIFEST) {
      return new Response(body, {
        status: res.status,
        headers: headers(res, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...cors(req),
        }),
      });
    }
    if (APK.test(path)) {
      return new Response(body, {
        status: res.status,
        headers: headers(res, res.ok
          ? {
            "Content-Type": "application/vnd.android.package-archive",
            "Cache-Control": "public, max-age=31536000, immutable",
          }
          : {
            "Content-Type": "application/vnd.android.package-archive",
            "Cache-Control": "no-store",
          }),
      });
    }
    return new Response(body, { status: res.status, headers: headers(res, { "Cache-Control": "no-store" }) });
  },
};
