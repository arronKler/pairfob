import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../lib/i18n";
import { ProtocolError } from "../../lib/protocol/errors";
import type { DesktopQuality, DesktopSource } from "../../lib/protocol/remote-desktop";
import type { DesktopConnection } from "./connection";
import type { DesktopPopoverKind } from "./desktop-popovers";
import type { DesktopMode } from "./desktop-prefs";
import { parseDesktopReason } from "./desktop-reason";

export type ReconfigurePhase = "preflight" | "connecting" | "live" | "reconnecting" | "disconnected";

type UseDesktopReconfigureArgs = {
  connRef: React.RefObject<DesktopConnection | null>;
  attemptRef: React.RefObject<number>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  phase: ReconfigurePhase;
  activePopover: DesktopPopoverKind | null;
  effectiveMode: DesktopMode;
  quality: DesktopQuality;
  effectiveAudio: boolean;
  canAudio: boolean;
  setDisplayName: (name: string) => void;
  setQuality: (next: DesktopQuality) => void;
  setAudioEnabled: (enabled: boolean) => void;
  setMuted: (muted: boolean) => void;
  reopenStream: (nextMode: DesktopMode, nextQuality: DesktopQuality, nextAudio: boolean, display?: string) => Promise<void>;
  onFatalError: (message: string, code?: string) => void;
};

function isFatalReconfigureError(err: unknown): err is ProtocolError {
  if (!(err instanceof ProtocolError)) return false;
  if (err.code === "kicked" || err.code === "forbidden") return true;
  return err.message.startsWith("[reason:") && !err.message.startsWith("[reason:display_unavailable]");
}

function isUnsupportedReconfigureError(err: unknown): boolean {
  return err instanceof ProtocolError && (err.code === "unknown_op" || err.code === "unsupported");
}

/** Manages live display enumeration and hot display/quality/audio switching with fallback reopen. */
export function useDesktopReconfigure({
  connRef,
  attemptRef,
  videoRef,
  phase,
  activePopover,
  effectiveMode,
  quality,
  effectiveAudio,
  canAudio,
  setDisplayName,
  setQuality,
  setAudioEnabled,
  setMuted,
  reopenStream,
  onFatalError,
}: UseDesktopReconfigureArgs) {
  const [sources, setSources] = useState<DesktopSource[]>([]);
  const [sourcesSwitchable, setSourcesSwitchable] = useState(false);
  const [activeSourceId, setActiveSourceId] = useState("");
  const [switchingDisplay, setSwitchingDisplay] = useState(false);
  const [switchingQuality, setSwitchingQuality] = useState(false);
  const [reconfigureError, setReconfigureError] = useState("");

  const sourcesSeqRef = useRef(0);
  const preferredDisplayRef = useRef("");
  const switchingDisplayRef = useRef(false);
  const activeSourceIdRef = useRef("");
  activeSourceIdRef.current = activeSourceId;

  const resetReconfigure = useCallback((clearPreferred = false) => {
    sourcesSeqRef.current += 1;
    switchingDisplayRef.current = false;
    if (clearPreferred) preferredDisplayRef.current = "";
    setSources([]);
    setSourcesSwitchable(false);
    setActiveSourceId("");
    setSwitchingDisplay(false);
    setSwitchingQuality(false);
    setReconfigureError("");
  }, []);

  const seedActiveSource = useCallback((sourceId?: string) => {
    if (!sourceId) return;
    setActiveSourceId(sourceId);
  }, []);

  const refreshSources = useCallback(async () => {
    const conn = connRef.current;
    if (!conn || !conn.canListSources) return;
    const token = attemptRef.current;
    const seq = ++sourcesSeqRef.current;
    try {
      const result = await conn.listSources();
      if (attemptRef.current !== token || sourcesSeqRef.current !== seq) return;
      if (!result) {
        setSources(prev => (prev.length ? [] : prev));
        setSourcesSwitchable(prev => (prev ? false : prev));
        return;
      }
      setSources(result.sources);
      setSourcesSwitchable(result.switchable);
      const active = result.sources.find(s => s.active);
      if (active) setActiveSourceId(active.id);
    } catch {
      /* ignore transient source enumeration errors without interrupting playback */
    }
  }, [attemptRef, connRef]);

  useEffect(() => {
    if (phase === "live") void refreshSources();
  }, [phase, refreshSources]);

  useEffect(() => {
    if (phase === "live" && activePopover === "quality") void refreshSources();
    if (activePopover !== "quality") setReconfigureError("");
  }, [phase, activePopover, refreshSources]);

  const handleSelectSource = useCallback(async (sourceId: string) => {
    const conn = connRef.current;
    if (!conn || phase !== "live" || switchingDisplayRef.current) return;
    if (!sourceId || sourceId === activeSourceIdRef.current) return;
    const token = attemptRef.current;
    switchingDisplayRef.current = true;
    setSwitchingDisplay(true);
    setReconfigureError("");
    try {
      const res = await conn.selectSource(sourceId);
      if (attemptRef.current !== token) return;
      sourcesSeqRef.current += 1;
      preferredDisplayRef.current = res.source_id;
      setDisplayName(res.display);
      setActiveSourceId(res.source_id);
      setSources(prev => prev.map(item => (
        item.id === res.source_id
          ? { ...item, name: res.display || item.name, width: res.width || item.width, height: res.height || item.height, active: true }
          : { ...item, active: false }
      )));
    } catch (err) {
      if (attemptRef.current !== token) return;
      if (isFatalReconfigureError(err)) {
        onFatalError(err.message, err.code);
        return;
      }
      const parsed = err instanceof Error ? parseDesktopReason(err.message, err instanceof ProtocolError ? err.code : undefined) : null;
      if (parsed?.kind === "display_unavailable") {
        setReconfigureError(t("desktop.reason.displayUnavailableTitle"));
        void refreshSources();
      } else {
        setReconfigureError(t("desktop.displaySwitchError"));
      }
    } finally {
      switchingDisplayRef.current = false;
      if (attemptRef.current === token) setSwitchingDisplay(false);
    }
  }, [attemptRef, connRef, onFatalError, phase, refreshSources, setDisplayName]);

  const handleSwitchQuality = useCallback(async (nextQuality: DesktopQuality) => {
    if (nextQuality === quality) return;
    setReconfigureError("");
    const conn = connRef.current;
    if (phase === "live" && conn) {
      const token = attemptRef.current;
      setSwitchingQuality(true);
      try {
        const res = await conn.setQuality({ quality: nextQuality });
        if (attemptRef.current !== token) return;
        setQuality(res.quality);
        return;
      } catch (err) {
        if (attemptRef.current !== token) return;
        if (isUnsupportedReconfigureError(err)) {
          setQuality(nextQuality);
          void reopenStream(effectiveMode, nextQuality, effectiveAudio, preferredDisplayRef.current || undefined);
          return;
        }
        if (isFatalReconfigureError(err)) {
          onFatalError(err.message, err.code);
          return;
        }
        setReconfigureError(t("desktop.qualitySwitchError"));
        return;
      } finally {
        if (attemptRef.current === token) setSwitchingQuality(false);
      }
    }
    setQuality(nextQuality);
    if (phase === "connecting") {
      void reopenStream(effectiveMode, nextQuality, effectiveAudio, preferredDisplayRef.current || undefined);
    }
  }, [attemptRef, connRef, effectiveAudio, effectiveMode, onFatalError, phase, quality, reopenStream, setQuality]);

  const handleToggleAudio = useCallback(async () => {
    if (!canAudio) return;
    const nextAudio = !effectiveAudio;
    setReconfigureError("");
    const conn = connRef.current;
    if (phase === "live" && conn) {
      const token = attemptRef.current;
      setSwitchingQuality(true);
      try {
        const res = await conn.setQuality({ audio: nextAudio });
        if (attemptRef.current !== token) return;
        setAudioEnabled(res.audio);
        setMuted(false);
        if (res.audio && videoRef.current) videoRef.current.muted = false;
        return;
      } catch (err) {
        if (attemptRef.current !== token) return;
        if (isUnsupportedReconfigureError(err) || (err instanceof ProtocolError && err.code === "conflict")) {
          setAudioEnabled(nextAudio);
          setMuted(false);
          void reopenStream(effectiveMode, quality, nextAudio, preferredDisplayRef.current || undefined);
          return;
        }
        if (isFatalReconfigureError(err)) {
          onFatalError(err.message, err.code);
          return;
        }
        setReconfigureError(t("desktop.qualitySwitchError"));
        return;
      } finally {
        if (attemptRef.current === token) setSwitchingQuality(false);
      }
    }
    setAudioEnabled(nextAudio);
    setMuted(false);
    if (phase === "connecting") {
      void reopenStream(effectiveMode, quality, nextAudio, preferredDisplayRef.current || undefined);
    }
  }, [attemptRef, canAudio, connRef, effectiveAudio, effectiveMode, onFatalError, phase, quality, reopenStream, setAudioEnabled, setMuted, videoRef]);

  return {
    sources,
    sourcesSwitchable,
    activeSourceId,
    switchingDisplay,
    switchingQuality,
    reconfigureError,
    preferredDisplayRef,
    resetReconfigure,
    seedActiveSource,
    refreshSources,
    handleSelectSource,
    handleSwitchQuality,
    handleToggleAudio,
  };
}
