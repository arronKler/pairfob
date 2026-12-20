import "./layout/desk-empty";
import { openCommandPalette } from "../features/command-palette";
import { commandPalettePorts } from "../features/command-palette/ports";
import { liveSession } from "../features/computers/catalog-store";
import {
  noteP2PFailure,
  p2pEnabled,
  sessionTransport,
  setTransportSwitching,
} from "../features/connection/connection-store";
import { DesktopScreen } from "../features/remote-desktop/desktop-surface";
import { usePaneId } from "../features/session/hooks";
import { openSettingsSection } from "../features/settings/actions";
import { t } from "../lib/i18n";
import { reasonForDiagnostic } from "../lib/p2p-diagnostics";
import { DirectError, directFailureDiagnostic } from "../lib/protocol/client";
import { useHerdAttentionCount } from "../pages/home";
import { leaveDesktop, openFilesFromDesktop, toggleDesktopLayoutRail } from "./desktop-nav";
import { commitView } from "./host";
import { goToScreen } from "./navigation-store";
import { clearNotice, showError, showStatus } from "./notices-store";

function openAttentionFromDesktop(): void {
  if (commandPalettePorts()) {
    openCommandPalette();
    return;
  }
  goToScreen("home");
  commitView();
}

let directRetrySeq = 0;

async function retryDirectConnection(): Promise<void> {
  if (!p2pEnabled() || sessionTransport() === "p2p") return;
  const session = liveSession();
  if (!session) return;
  const seq = ++directRetrySeq;
  setTransportSwitching(true);
  if (session.isConnected()) showStatus(t("settings.networkTryingP2P"), true);
  try {
    await session.switchTransport("p2p");
    if (seq !== directRetrySeq || liveSession() !== session) return;
    if (sessionTransport() === "p2p") showStatus(t("settings.networkP2PConnected"));
    else clearNotice();
  } catch (error) {
    if (seq !== directRetrySeq || liveSession() !== session) return;
    const diagnostic = directFailureDiagnostic(error);
    const candidates = error instanceof DirectError ? error.candidates ?? null : null;
    noteP2PFailure(diagnostic, candidates);
    const detail = reasonForDiagnostic(diagnostic, candidates, false);
    showError(detail ? `${t("settings.networkP2PFailed")} ${detail}` : t("settings.networkP2PFailed"));
  } finally {
    if (seq === directRetrySeq && liveSession() === session) setTransportSwitching(false);
  }
}

export function DesktopRoute({ railCollapsed }: { railCollapsed?: boolean }) {
  const attentionCount = useHerdAttentionCount();
  const paneId = usePaneId();
  return (
    <DesktopScreen
      onBack={leaveDesktop}
      onOpenSettings={() => openSettingsSection("connection")}
      onRetryDirect={() => void retryDirectConnection()}
      onToggleRail={railCollapsed !== undefined ? toggleDesktopLayoutRail : undefined}
      railCollapsed={railCollapsed}
      attentionCount={attentionCount}
      onOpenAttention={openAttentionFromDesktop}
      onOpenFiles={paneId ? openFilesFromDesktop : undefined}
    />
  );
}
