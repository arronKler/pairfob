import { t } from "./i18n.ts";
import { ProtocolError } from "./protocol/errors.ts";
import { parseOriginIceServers } from "./protocol/ice-servers.ts";
import type { MuxProtocol } from "./protocol/mux.ts";
import { fetchWithTimeout, type FetchLike } from "./request-timeout.ts";
import { relayOrigin, relayURLFor, webSocketURLFor } from "./runtime-config.ts";

export type { MuxProtocol };
export type OriginConfig = { protocol: MuxProtocol; build: string; p2p: boolean; iceServers?: RTCIceServer[] };

export function parseOriginConfig(value: unknown): OriginConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProtocolError("bad_message", t("err.originShape"));
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== 2) {
    throw new ProtocolError("bad_message", t("err.originVersion"));
  }
  if (typeof record.build !== "string") {
    throw new ProtocolError("bad_message", t("err.originBuild"));
  }
  if (record.p2p !== undefined && typeof record.p2p !== "boolean") {
    throw new ProtocolError("bad_message", t("err.originShape"));
  }
  const config: OriginConfig = { protocol: record.protocol, build: record.build, p2p: record.p2p === true };
  if (record.ice_servers !== undefined) {
    const iceServers = parseOriginIceServers(record.ice_servers);
    if (!iceServers) throw new ProtocolError("bad_message", t("err.originShape"));
    if (iceServers.length > 0) config.iceServers = iceServers;
  }
  return config;
}

/** Network failures may recover; invalid origin configuration must remain rejected. */
export function originConfigErrorIsRecoverable(error: unknown): boolean {
  if (!(error instanceof ProtocolError)) return false;
  return error.code === "bad_relay" || error.code === "timeout";
}

export async function loadOriginConfig(
  fetchImpl: FetchLike = fetch,
  origin: string = relayOrigin(),
): Promise<OriginConfig> {
  let response: Response;
  try {
    response = await fetchWithTimeout(fetchImpl, relayURLFor(origin, "/api/config"), { cache: "no-store" });
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("bad_relay", t("err.originRead"));
  }
  if (!response.ok) throw new ProtocolError("bad_relay", t("err.originRead"));
  try {
    return parseOriginConfig(await response.json());
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("bad_message", t("err.originShape"));
  }
}

export const ORIGIN_PROBE_TIMEOUT_MS = 5_000;

/**
 * One real request to the origin. Whether the phone can reach Pairfob is
 * decided here, not by `navigator.onLine`: Android Chrome can keep reporting
 * offline after a return from the background while requests still succeed.
 */
export async function probeOrigin(
  fetchImpl: FetchLike = fetch,
  origin: string = relayOrigin(),
): Promise<boolean> {
  try {
    const response = await fetchWithTimeout(fetchImpl, relayURLFor(origin, "/api/config"), { cache: "no-store" }, { timeoutMs: ORIGIN_PROBE_TIMEOUT_MS });
    return response.ok;
  } catch {
    return false;
  }
}

/** Client WS URL on the relay. Origin config is pairfob.v2 only; never `/v1/ws`. */
export function clientWsURL(
  protocol: MuxProtocol,
  origin: string,
  query?: { daemonId?: string; pairTicket?: string },
): string {
  if (protocol !== 2) {
    throw new ProtocolError("bad_message", t("err.originVersion"));
  }
  const url = new URL(webSocketURLFor(origin, "/v2/ws"));
  url.searchParams.set("role", "client");
  if (query?.daemonId) url.searchParams.set("daemon_id", query.daemonId);
  if (query?.pairTicket) url.searchParams.set("pair_ticket", query.pairTicket);
  return url.toString();
}
