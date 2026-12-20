export const DEFAULT_DIRECT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

let originIceServers: RTCIceServer[] | null = null;

function cloneIceServer(server: RTCIceServer): RTCIceServer {
  const copy: RTCIceServer = {
    urls: Array.isArray(server.urls) ? [...server.urls] : server.urls,
  };
  if (server.username !== undefined) copy.username = server.username;
  if (server.credential !== undefined) copy.credential = server.credential;
  return copy;
}

const ICE_URL_SCHEME_PATTERN = /^(?:stuns?|turns?):[^\s#]+$/i;

function normalizeIceUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || !ICE_URL_SCHEME_PATTERN.test(trimmed)) return null;
  const colon = trimmed.indexOf(":");
  const rest = trimmed.slice(colon + 1);
  if (!rest || rest.startsWith("/") || rest.startsWith("?")) return null;
  return trimmed;
}

function normalizeIceServer(entry: unknown): RTCIceServer | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  let urls: string | string[];
  if (typeof record.urls === "string") {
    const valid = normalizeIceUrl(record.urls);
    if (!valid) return null;
    urls = valid;
  } else if (Array.isArray(record.urls) && record.urls.length > 0) {
    const list: string[] = [];
    for (const item of record.urls) {
      const valid = normalizeIceUrl(item);
      if (!valid) return null;
      list.push(valid);
    }
    urls = list;
  } else {
    return null;
  }
  if (record.username !== undefined && typeof record.username !== "string") return null;
  if (record.credential !== undefined && typeof record.credential !== "string") return null;
  const out: RTCIceServer = { urls };
  if (record.username !== undefined) out.username = record.username;
  if (record.credential !== undefined) out.credential = record.credential;
  return out;
}

/** Validate an untrusted `ice_servers` JSON array from `/api/config`. */
export function parseOriginIceServers(value: unknown): RTCIceServer[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: RTCIceServer[] = [];
  for (const item of value) {
    const server = normalizeIceServer(item);
    if (!server) return undefined;
    parsed.push(server);
  }
  return parsed;
}

export function setOriginIceServers(servers: RTCIceServer[] | undefined): void {
  if (!servers || servers.length === 0) {
    originIceServers = null;
    return;
  }
  const parsed = parseOriginIceServers(servers);
  originIceServers = parsed && parsed.length > 0 ? parsed : null;
}

export function directIceServers(): RTCIceServer[] {
  const source = originIceServers ?? DEFAULT_DIRECT_ICE_SERVERS;
  return source.map(cloneIceServer);
}
