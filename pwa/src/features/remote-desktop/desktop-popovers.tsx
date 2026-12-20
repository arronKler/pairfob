import { X } from "lucide-react";
import { t } from "../../lib/i18n";
import type { DesktopEvent, DesktopQuality, DesktopSource } from "../../lib/protocol/remote-desktop";
import { Button } from "../../shared/ui/primitives";
import { DesktopClipboardPopover } from "./desktop-clipboard-popover";
import type { DesktopMetricSample } from "./desktop-metrics";
import type { DesktopMode } from "./desktop-prefs";

export type DesktopPopoverKind = "stats" | "quality" | "shortcuts" | "clipboard";

type PopoversProps = {
  open: DesktopPopoverKind | null;
  sample: DesktopMetricSample | null;
  quality: DesktopQuality;
  displayName: string;
  sources?: readonly DesktopSource[];
  sourcesSwitchable?: boolean;
  activeSourceId?: string;
  switchingDisplay?: boolean;
  switchingQuality?: boolean;
  reconfigureError?: string;
  mode: DesktopMode;
  canControl: boolean;
  audioSupported: boolean;
  audioEnabled: boolean;
  onClose: () => void;
  onSelectSource?: (sourceId: string) => void;
  onSwitchQuality: (q: DesktopQuality) => void;
  onSwitchMode: (m: DesktopMode) => void;
  onToggleAudio: () => void;
  onSendKey: (event: Extract<DesktopEvent, { kind: "key" }>) => void;
  onReadClipboard: () => Promise<string>;
  onWriteClipboard: (text: string) => Promise<void>;
};

const QUALITY_OPTIONS: ReadonlyArray<{ id: DesktopQuality; labelKey: "desktop.balanced" | "desktop.detail" | "desktop.motion"; descKey: "desktop.balancedDesc" | "desktop.detailDesc" | "desktop.motionDesc" }> = [
  { id: "balanced", labelKey: "desktop.balanced", descKey: "desktop.balancedDesc" },
  { id: "detail", labelKey: "desktop.detail", descKey: "desktop.detailDesc" },
  { id: "motion", labelKey: "desktop.motion", descKey: "desktop.motionDesc" },
];

const SYSTEM_SHORTCUTS: ReadonlyArray<{ keyLabel: string; nameKey: "desktop.key.switchApp" | "desktop.key.spotlight" | "desktop.key.copy" | "desktop.key.paste" | "desktop.key.closeWin" | "desktop.key.lockMac"; code: string; modifiers: number }> = [
  { keyLabel: "⌘Tab", nameKey: "desktop.key.switchApp", code: "Tab", modifiers: 8 },
  { keyLabel: "⌘Space", nameKey: "desktop.key.spotlight", code: "Space", modifiers: 8 },
  { keyLabel: "⌘C", nameKey: "desktop.key.copy", code: "KeyC", modifiers: 8 },
  { keyLabel: "⌘V", nameKey: "desktop.key.paste", code: "KeyV", modifiers: 8 },
  { keyLabel: "⌘W", nameKey: "desktop.key.closeWin", code: "KeyW", modifiers: 8 },
  { keyLabel: "⌃⌘Q", nameKey: "desktop.key.lockMac", code: "KeyQ", modifiers: 10 },
];

function formatMs(value: number | undefined): string {
  return value === undefined ? "—" : `${value.toFixed(1)} ms`;
}

export function DesktopPopovers({
  open,
  sample,
  quality,
  displayName,
  sources = [],
  sourcesSwitchable = false,
  activeSourceId = "",
  switchingDisplay = false,
  switchingQuality = false,
  reconfigureError = "",
  mode,
  canControl,
  audioSupported,
  audioEnabled,
  onClose,
  onSelectSource,
  onSwitchQuality,
  onSwitchMode,
  onToggleAudio,
  onSendKey,
  onReadClipboard,
  onWriteClipboard,
}: PopoversProps) {
  if (!open) return null;

  if (open === "clipboard") {
    return (
      <DesktopClipboardPopover
        controlActive={canControl && mode === "control"}
        onClose={onClose}
        onReadClipboard={onReadClipboard}
        onWriteClipboard={onWriteClipboard}
      />
    );
  }

  if (open === "stats") {
    const res = sample?.width && sample?.height ? `${sample.width}×${sample.height}` : "—";
    const proto = sample?.protocol ? `P2P ${sample.protocol.toUpperCase()}` : "P2P";
    const rtt = sample?.rttMS !== undefined ? `${Math.round(sample.rttMS)} ms` : "—";
    const fps = sample?.fps !== undefined ? `${Math.round(sample.fps)} fps` : "—";
    const mbps = sample?.receivedMbps !== undefined ? `${sample.receivedMbps.toFixed(2)} Mbps` : "—";
    const dropped = sample?.dropped !== undefined ? String(sample.dropped) : "0";

    return (
      <div className="rd-popover is-left" role="dialog" aria-label={t("desktop.stats")}>
        <div className="rd-pop-head">
          <span>{t("desktop.diagTitle")}</span>
          <Button className="rd-pop-close" onClick={onClose} aria-label={t("desktop.close")}>
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
        <div className="rd-stat-grid">
          <div className="rd-stat-cell">
            <div className="rd-stat-k">{t("desktop.diagTransport")}</div>
            <div className="rd-stat-v is-ok">{proto}</div>
          </div>
          <div className="rd-stat-cell">
            <div className="rd-stat-k">{t("desktop.rtt")}</div>
            <div className="rd-stat-v">{rtt}</div>
          </div>
          <div className="rd-stat-cell">
            <div className="rd-stat-k">{t("desktop.diagRes")}</div>
            <div className="rd-stat-v">{res}</div>
          </div>
          <div className="rd-stat-cell">
            <div className="rd-stat-k">{t("desktop.diagRate")}</div>
            <div className="rd-stat-v">{fps} · {mbps}</div>
          </div>
        </div>
        <div className="rd-timing-row"><span>{t("desktop.encoding")}</span><b>{formatMs(sample?.encodeMS)}</b></div>
        <div className="rd-timing-row"><span>{t("desktop.buffer")}</span><b>{formatMs(sample?.jitterBufferMS)}</b></div>
        <div className="rd-timing-row"><span>{t("desktop.decoding")}</span><b>{formatMs(sample?.decodeMS)}</b></div>
        <div className="rd-timing-row"><span>{t("desktop.presentation")}</span><b>{formatMs(sample?.compositorMS)}</b></div>
        <div className="rd-timing-row"><span>{t("desktop.diagRelay")}</span><b className="is-ok">0 B · {dropped}</b></div>
      </div>
    );
  }

  if (open === "quality") {
    const canSwitchDisplays = Boolean(sourcesSwitchable && sources.length > 1 && onSelectSource);
    const activeSource = sources.find(s => (activeSourceId ? s.id === activeSourceId : s.active)) ?? sources[0];

    return (
      <div className="rd-popover" role="dialog" aria-label={t("desktop.qualityAudio")}>
        <div className="rd-pop-head">
          <span>{t("desktop.qualityAudio")}</span>
          <Button className="rd-pop-close" onClick={onClose} aria-label={t("desktop.close")}>
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
        <div className="rd-pop-hint">{t("desktop.qualitySwitchNote")}</div>
        <div className="rd-pop-grid-3">
          {QUALITY_OPTIONS.map(option => (
            <Button
              key={option.id}
              className={`rd-pop-option${quality === option.id ? " is-selected" : ""}`}
              onClick={() => onSwitchQuality(option.id)}
              aria-pressed={quality === option.id}
              disabled={switchingQuality}
            >
              <span className="rd-pop-opt-title">{t(option.labelKey)}</span>
              <span className="rd-pop-opt-sub">{t(option.descKey)}</span>
            </Button>
          ))}
        </div>

        {canControl && (
          <div className="rd-pop-row">
            <span>{t("desktop.mode")}</span>
            <div className="rd-pop-pair">
              <Button
                className={`rd-pop-chip${mode === "view" ? " is-selected" : ""}`}
                onClick={() => onSwitchMode("view")}
              >
                {t("desktop.modeViewShort")}
              </Button>
              <Button
                className={`rd-pop-chip${mode === "control" ? " is-selected" : ""}`}
                onClick={() => onSwitchMode("control")}
              >
                {t("desktop.modeControlShort")}
              </Button>
            </div>
          </div>
        )}

        {canSwitchDisplays ? (
          <div className="rd-pop-display">
            <div className="rd-pop-display-row">
              <span>{t("desktop.displays")}</span>
              {switchingDisplay && <span className="rd-pop-muted">{t("desktop.displaySwitching")}</span>}
            </div>
            <div className="rd-display-list" role="group" aria-label={t("desktop.displays")}>
              {sources.map(source => {
                const isActive = activeSourceId ? source.id === activeSourceId : source.active;
                return (
                  <Button
                    key={source.id}
                    className={`rd-pop-display-opt${isActive ? " is-selected" : ""}`}
                    onClick={() => { if (!isActive) onSelectSource?.(source.id); }}
                    aria-pressed={isActive}
                    disabled={switchingDisplay}
                  >
                    <span className="rd-pop-display-name">
                      <span>{source.name}</span>
                      {source.primary && <span className="rd-pop-badge">{t("desktop.displayPrimary")}</span>}
                    </span>
                    {source.width > 0 && source.height > 0 && (
                      <span className="rd-pop-display-res">{source.width}×{source.height}</span>
                    )}
                  </Button>
                );
              })}
            </div>
          </div>
        ) : (activeSource || displayName) && (
          <div className="rd-pop-display">
            <div className="rd-pop-display-row">
              <span>{t("desktop.displayActive")}</span>
              <b>
                {activeSource?.name || displayName}
                {activeSource && activeSource.width > 0 && activeSource.height > 0
                  ? ` · ${activeSource.width}×${activeSource.height}`
                  : ""}
              </b>
            </div>
            <div className="rd-pop-hint">{t("desktop.displayNote")}</div>
          </div>
        )}

        <div className="rd-pop-row">
          <span>{t("desktop.audio")}</span>
          {audioSupported ? (
            <Button
              className={`rd-pop-chip${audioEnabled ? " is-selected" : ""}`}
              onClick={onToggleAudio}
              aria-pressed={audioEnabled}
              disabled={switchingQuality}
            >
              {audioEnabled ? t("desktop.audioOn") : t("desktop.audioOff")}
            </Button>
          ) : (
            <span className="rd-pop-muted">{t("desktop.audioUnavailable")}</span>
          )}
        </div>

        {reconfigureError && (
          <div className="rd-pop-error" role="alert">{reconfigureError}</div>
        )}
      </div>
    );
  }

  return (
    <div className="rd-popover rd-popover-shortcuts" role="dialog" aria-label={t("desktop.shortcuts")}>
      <div className="rd-pop-head">
        <span>{t("desktop.shortcuts")}</span>
        <Button className="rd-pop-close" onClick={onClose} aria-label={t("desktop.close")}>
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      <div className="rd-pop-hint">{t("desktop.shortcutsHint")}</div>
      <div className="rd-pop-grid-2">
        {SYSTEM_SHORTCUTS.map(item => (
          <Button
            key={item.keyLabel}
            className="rd-pop-option is-left"
            onClick={() => {
              onSendKey({ kind: "key", code: item.code, modifiers: item.modifiers });
              onClose();
            }}
          >
            <span className="rd-pop-mono">{item.keyLabel}</span>
            <span className="rd-pop-opt-sub">{t(item.nameKey)}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}
