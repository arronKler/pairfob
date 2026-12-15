import { t } from "../../lib/i18n";
import type { NetworkMode } from "../../lib/network-mode";
import { p2pFailureReason } from "../../lib/p2p-diagnostics";
import type {
  DirectCandidateSummary,
  DirectFailureDiagnostic,
  FinishedP2PAttemptObservation,
} from "../../lib/protocol/client";

/**
 * Pure copy for the settings connection card. The caller supplies the live
 * transport observation; this file does not read application state.
 */

export type SettingsNetworkInput = {
  sessionTransport: "relay" | "p2p";
  relayRttMs: number | null;
  p2pEnabled: boolean;
  networkMode: NetworkMode;
  lastP2PAttempt: FinishedP2PAttemptObservation | null;
  lastP2PFailure?: DirectFailureDiagnostic | null;
  lastP2PCandidates?: DirectCandidateSummary | null;
};

export function settingsNetworkPath(input: SettingsNetworkInput): string {
  if (input.sessionTransport === "p2p") {
    return input.relayRttMs === null ? t("settings.networkP2PPending") : t("settings.networkRttP2P", { ms: input.relayRttMs });
  }
  if (input.p2pEnabled && input.networkMode === "p2p") {
    return input.relayRttMs === null ? t("settings.networkP2PRelayPending") : t("settings.networkP2PRelay", { ms: input.relayRttMs });
  }
  return input.relayRttMs === null ? t("settings.networkRelayPending") : t("settings.networkRttRelay", { ms: input.relayRttMs });
}

/**
 * The path in use and what it measures, without the preference beside it: a
 * head too narrow for the whole sentence still says how the computer is reached.
 */
export function settingsNetworkPathInUse(input: Pick<SettingsNetworkInput, "sessionTransport" | "relayRttMs">): string {
  if (input.sessionTransport === "p2p") {
    return input.relayRttMs === null ? t("settings.networkP2PPending") : t("settings.networkRttP2P", { ms: input.relayRttMs });
  }
  return input.relayRttMs === null ? t("settings.networkRelayPending") : t("settings.networkRttRelay", { ms: input.relayRttMs });
}

export function settingsNetworkHelp(input: Pick<SettingsNetworkInput, "networkMode">): string {
  if (input.networkMode === "p2p") return t("settings.networkP2PNote");
  return t("settings.networkNote");
}

export function settingsNetworkP2PFail(input: SettingsNetworkInput): string {
  const failure = input.lastP2PFailure
    ?? (input.lastP2PAttempt?.result === "failed" ? input.lastP2PAttempt.extra as DirectFailureDiagnostic : null);
  const candidates = input.lastP2PCandidates ?? input.lastP2PAttempt?.candidates ?? null;
  return p2pFailureReason({
    p2pEnabled: input.p2pEnabled,
    networkMode: input.networkMode,
    sessionTransport: input.sessionTransport,
    lastP2PFailure: failure,
    lastP2PCandidates: candidates,
  });
}
