import { t } from "./i18n.ts";
import type { NetworkMode } from "./network-mode.ts";
import type { DirectCandidateSummary, DirectFailureDiagnostic } from "./protocol/direct-peer.ts";

export type P2PDiagnosticInput = {
  p2pEnabled: boolean;
  networkMode: NetworkMode;
  sessionTransport?: "relay" | "p2p";
  lastP2PFailure: DirectFailureDiagnostic | null;
  lastP2PCandidates?: DirectCandidateSummary | null;
};

export type P2PReasonOptions = {
  /** Also report WebRTC unavailability when `RTCPeerConnection` is missing and no failure was logged yet. */
  detectUnsupported?: boolean;
  /** Also surface origin kill-switch or Relay-only mode reasons (used for `p2p_required` refusals). */
  includeConfigState?: boolean;
  /** Return a generic fallback string when `lastP2PFailure` is `unavailable` / `unknown` / `cancelled`. */
  includeFallback?: boolean;
};

/**
 * Project a sanitized P2P failure diagnostic and candidate summary into a concise,
 * actionable EN/ZH reason string without exposing SDP or IP addresses.
 */
export function p2pFailureReason(
  input: P2PDiagnosticInput,
  options?: P2PReasonOptions,
): string {
  if (input.sessionTransport === "p2p") return "";
  if (!input.p2pEnabled) {
    return options?.includeConfigState ? t("settings.networkP2POff") : "";
  }
  if (input.networkMode === "relay") {
    return options?.includeConfigState ? t("settings.networkRelayPinned") : "";
  }
  const diagnostic = input.lastP2PFailure
    ?? (options?.detectUnsupported && typeof RTCPeerConnection === "undefined" ? "unsupported" : null);
  if (!diagnostic) return "";
  return reasonForDiagnostic(diagnostic, input.lastP2PCandidates ?? null, options?.includeFallback ?? true);
}

export function reasonForDiagnostic(
  diagnostic: DirectFailureDiagnostic,
  candidates: DirectCandidateSummary | null = null,
  includeFallback = true,
): string {
  switch (diagnostic) {
    case "unsupported":
      return t("settings.networkP2PFailedUnsupported");
    case "ice_timeout":
    case "offer":
      return t("settings.networkP2PFailedICE");
    case "ice_failed":
      return t("settings.networkP2PFailedICENone");
    case "channel_timeout":
    case "channel_failed":
      if (candidates && candidates.host > 0 && candidates.srflx === 0 && candidates.relay === 0) {
        return t("settings.networkP2PFailedNoStun");
      }
      return t("settings.networkP2PFailedChannel");
    case "signal":
    case "answer":
      return t("settings.networkP2PFailedSignal");
    case "handshake":
    case "commit":
    case "probe":
      return t("settings.networkP2PFailedVerify");
    default:
      return includeFallback ? t("settings.networkP2PFailed") : "";
  }
}

export function p2pCandidateSummaryText(candidates: DirectCandidateSummary | null | undefined): string {
  if (!candidates) return "";
  return t("settings.p2pCandidatesSummary", {
    host: candidates.host,
    srflx: candidates.srflx,
    relay: candidates.relay,
  });
}
