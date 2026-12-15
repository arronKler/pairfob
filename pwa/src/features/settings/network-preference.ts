/** Shared network preference action for Settings and attachment connection UI. */
import { liveSession } from "../computers/catalog-store";
import {
  networkMode,
  noteP2PFailure,
  p2pEnabled,
  sessionTransport,
  setNetworkMode,
  setTransportSwitching,
} from "../connection/connection-store";
import { clearNotice, showError, showStatus } from "../../app/notices-store";
import { t } from "../../lib/i18n";
import type { NetworkMode } from "../../lib/network-mode";
import { reasonForDiagnostic } from "../../lib/p2p-diagnostics";
import { DirectError, directFailureDiagnostic, type LiveSession } from "../../lib/protocol/client";

// The connection coordinator owns the inactive session pool. Its narrow port
// keeps this action independent of screens, terminal rendering and lifecycle.
let syncInactiveTransportMode: (mode: NetworkMode, active?: LiveSession) => void = () => {};
export function bindInactiveNetworkPreference(sync: typeof syncInactiveTransportMode): void {
  syncInactiveTransportMode = sync;
}

let networkModeSeq = 0;

function p2pFailureMessage(error: unknown): string {
  const diagnostic = directFailureDiagnostic(error);
  const candidates = error instanceof DirectError ? error.candidates ?? null : null;
  const detail = reasonForDiagnostic(diagnostic, candidates, false);
  return detail ? `${t("settings.networkP2PFailed")} ${detail}` : t("settings.networkP2PFailed");
}

export async function selectNetworkMode(mode: NetworkMode): Promise<void> {
  if (mode === "p2p" && !p2pEnabled()) return;
  const retry = mode === "p2p" && sessionTransport() !== "p2p";
  if (networkMode() === mode && !retry) return;
  setNetworkMode(mode);
  const session = liveSession();
  const seq = ++networkModeSeq;
  if (!session) {
    syncInactiveTransportMode(mode);
    return;
  }
  syncInactiveTransportMode(mode, session);
  const fromP2P = sessionTransport() === "p2p";
  const connected = session.isConnected();
  setTransportSwitching(true);
  if (connected) {
    if (mode === "p2p") showStatus(t("settings.networkTryingP2P"), true);
    else if (mode === "relay" && fromP2P) showStatus(t("settings.networkSwitchingRelay"), true);
    else if (mode === "auto" && !fromP2P && p2pEnabled()) showStatus(t("settings.networkTryingP2P"));
  }
  try {
    await session.switchTransport(mode);
    if (seq !== networkModeSeq || liveSession() !== session) return;
    if (mode === "p2p" && sessionTransport() === "p2p") showStatus(t("settings.networkP2PConnected"));
    else clearNotice();
  } catch (error) {
    if (seq !== networkModeSeq || liveSession() !== session) return;
    if (mode !== "relay") {
      noteP2PFailure(
        directFailureDiagnostic(error),
        error instanceof DirectError ? error.candidates ?? null : undefined,
      );
    }
    showError(mode === "relay" ? t("settings.networkRelayFailed") : p2pFailureMessage(error));
  } finally {
    if (seq === networkModeSeq && liveSession() === session) setTransportSwitching(false);
  }
}
