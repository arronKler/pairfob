import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../lib/i18n";
import { ProtocolError } from "../../lib/protocol/errors";
import type { DesktopEvent, DesktopQuality } from "../../lib/protocol/remote-desktop";
import type { LiveSession } from "../../lib/protocol/session-types";
import { DesktopConnection } from "./connection";
import type { DesktopSurfaceMode } from "./desktop-input-mode";
import type { DesktopMetricSample } from "./desktop-metrics";
import type { DesktopPopoverKind } from "./desktop-popovers";
import { useDesktopPrefs, type DesktopMode } from "./desktop-prefs";
import { isAutoRetryableDesktopError, parseDesktopReason, type DesktopReasonKind } from "./desktop-reason";
import { useDesktopReconfigure } from "./desktop-reconfigure";
import { setDesktopLive } from "./desktop-status";
import { useDesktopWakeLock } from "./desktop-wake-lock";
import type { DirectZoomCallbacks } from "./desktop-zoom-gestures";
import { attachScreenInput } from "./screen-input";
import { trackpadAim, type ScreenPoint } from "./trackpad-aim";

export { isAutoRetryableDesktopError, parseDesktopReason, type DesktopReasonKind } from "./desktop-reason";

export type StreamPhase = "preflight" | "connecting" | "live" | "reconnecting" | "disconnected";

const AUTO_RECONNECT_DELAYS_MS = [800, 1500, 2500, 4000] as const;
const STABLE_PLAYBACK_MS = 10_000;
export const MAX_AUTO_RECONNECT_ATTEMPTS = AUTO_RECONNECT_DELAYS_MS.length;

type UseDesktopSessionArgs = {
  hostId?: string;
  session: LiveSession | null;
  direct: boolean;
  canView: boolean;
  canControl: boolean;
  canAudio: boolean;
  surface: DesktopSurfaceMode;
  directZoomRef?: React.RefObject<DirectZoomCallbacks | undefined>;
};

export function useDesktopSession({
  hostId,
  session,
  direct,
  canView,
  canControl,
  canAudio,
  surface,
  directZoomRef,
}: UseDesktopSessionArgs) {
  const prefs = useDesktopPrefs();
  const canStart = Boolean(direct && canView && session?.desktop);

  const surfaceRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const ringRef = useRef<HTMLSpanElement>(null);
  const connRef = useRef<DesktopConnection | null>(null);
  const inputRef = useRef<ReturnType<typeof attachScreenInput> | null>(null);
  const attemptRef = useRef(0);
  const lastHostRef = useRef(hostId);
  const waitingForUserRef = useRef(false);
  const resumeOnVisibleRef = useRef(false);
  const autoRetryCountRef = useRef(0);
  const reconnectTimerRef = useRef(0);
  const streamGrantedControlRef = useRef(false);
  const cursorRef = useRef<ScreenPoint>({ x: 0.5, y: 0.5 });
  const failActiveRef = useRef<(message: string, code?: string) => void>(() => {});
  const resetReconfigureRef = useRef<(clearPreferred?: boolean) => void>(() => {});
  const seedActiveSourceRef = useRef<(sourceId?: string) => void>(() => {});

  const [phase, setPhase] = useState<StreamPhase>("preflight");
  const [connectingStep, setConnectingStep] = useState<"p2p" | "media">("p2p");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [error, setError] = useState("");
  const [reasonKind, setReasonKind] = useState<DesktopReasonKind | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [mode, setMode] = useState<DesktopMode>(() => (canControl ? prefs.defaultMode : "view"));
  const [quality, setQuality] = useState<DesktopQuality>(prefs.defaultQuality);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(() => canAudio && prefs.defaultAudio);
  const [muted, setMuted] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [stalled, setStalled] = useState(false);
  const [dragLock, setDragLock] = useState(false);
  const [imeOpen, setImeOpen] = useState(false);
  const [activePopover, setActivePopover] = useState<DesktopPopoverKind | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [cursor, setCursor] = useState<ScreenPoint>({ x: 0.5, y: 0.5 });
  const [sample, setSample] = useState<DesktopMetricSample | null>(null);

  const effectiveMode: DesktopMode = canControl ? mode : "view";
  const effectiveAudio = canAudio && audioEnabled;

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const latestRef = useRef({ canStart, effectiveMode, quality, effectiveAudio, phase });
  latestRef.current = { canStart, effectiveMode, quality, effectiveAudio, phase };

  const clearReconnectTimer = useCallback(() => {
    if (!reconnectTimerRef.current) return;
    window.clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = 0;
  }, []);

  const sendEvent = useCallback((event: DesktopEvent): boolean => {
    return connRef.current?.send(event) === true;
  }, []);

  const releaseDragLock = useCallback(() => {
    setDragLock(prev => {
      if (prev) connRef.current?.send({ kind: "up", ...cursorRef.current, button: "left" });
      return false;
    });
  }, []);

  const stopStream = useCallback((nextPhase: StreamPhase, nextError = "", manual = false) => {
    attemptRef.current += 1;
    clearReconnectTimer();
    streamGrantedControlRef.current = false;
    failActiveRef.current = () => {};
    if (manual) {
      waitingForUserRef.current = true;
      resumeOnVisibleRef.current = false;
      autoRetryCountRef.current = 0;
      setReconnectAttempt(0);
    }
    releaseDragLock();
    const active = connRef.current;
    connRef.current = null;
    active?.close();
    resetReconfigureRef.current(manual);
    setPhase(nextPhase);
    setError(nextError);
    setReasonKind(null);
    setDisplayName("");
    setStalled(false);
    setZoom(1);
    setImeOpen(false);
    setActivePopover(null);
    setSample(null);
  }, [clearReconnectTimer, releaseDragLock]);

  const startStreamRef = useRef<(
    nextMode: DesktopMode,
    nextQuality: DesktopQuality,
    nextAudio: boolean,
    automatic?: boolean,
    display?: string,
  ) => Promise<void>>(async () => {});

  const startStream = useCallback(async (
    nextMode: DesktopMode,
    nextQuality: DesktopQuality,
    nextAudio: boolean,
    automatic = false,
    display?: string,
  ) => {
    if (automatic && waitingForUserRef.current) return;
    clearReconnectTimer();
    if (!direct || !canView || !session?.desktop || !videoRef.current) {
      setPhase("preflight");
      return;
    }
    const previous = connRef.current;
    connRef.current = null;
    previous?.close();

    const token = ++attemptRef.current;
    waitingForUserRef.current = false;
    resumeOnVisibleRef.current = false;
    streamGrantedControlRef.current = false;
    resetReconfigureRef.current(false);
    if (!automatic) {
      autoRetryCountRef.current = 0;
      setReconnectAttempt(0);
    }
    cursorRef.current = { x: 0.5, y: 0.5 };
    setCursor({ x: 0.5, y: 0.5 });
    setError("");
    setReasonKind(null);
    setStalled(false);
    setDragLock(false);
    setDisplayName("");
    setConnectingStep("p2p");
    setPhase(automatic && autoRetryCountRef.current > 0 ? "reconnecting" : "connecting");

    let live: DesktopConnection | undefined;
    const fail = (message: string, code?: string) => {
      if (attemptRef.current !== token) return;
      const failedAttempt = ++attemptRef.current;
      connRef.current = null;
      streamGrantedControlRef.current = false;
      failActiveRef.current = () => {};
      releaseDragLock();
      setStalled(false);
      setZoom(1);
      setImeOpen(false);
      setActivePopover(null);

      const parsed = parseDesktopReason(message, code);
      const cleanMessage = parsed.cleanMessage || message;
      if (parsed.kind === "display_unavailable") resetReconfigureRef.current(true);

      const retryable = isAutoRetryableDesktopError(message, code);
      if (retryable && autoRetryCountRef.current < MAX_AUTO_RECONNECT_ATTEMPTS) {
        const nextAttempt = ++autoRetryCountRef.current;
        const delayMs = AUTO_RECONNECT_DELAYS_MS[nextAttempt - 1]!;
        setReconnectAttempt(nextAttempt);
        setReasonKind(parsed.kind);
        setError(cleanMessage);
        if (document.hidden) {
          resumeOnVisibleRef.current = true;
          setPhase("disconnected");
          return;
        }
        setPhase("reconnecting");
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = 0;
          if (attemptRef.current !== failedAttempt || waitingForUserRef.current) return;
          if (document.hidden) {
            resumeOnVisibleRef.current = true;
            return;
          }
          const cur = latestRef.current;
          if (!cur.canStart) return;
          void startStreamRef.current(cur.effectiveMode, cur.quality, cur.effectiveAudio, true);
        }, delayMs);
        return;
      }

      waitingForUserRef.current = true;
      resumeOnVisibleRef.current = false;
      setReasonKind(parsed.kind);
      setPhase("disconnected");
      setError(cleanMessage);
    };
    failActiveRef.current = fail;

    try {
      live = new DesktopConnection(session.desktop(), videoRef.current, fail, nextStalled => {
        if (attemptRef.current !== token) return;
        setStalled(nextStalled);
        if (nextStalled) releaseDragLock();
      });
      connRef.current = live;
      const allowControl = nextMode === "control" && canControl;
      const allowAudio = nextAudio && canAudio;
      streamGrantedControlRef.current = allowControl;
      await live.start(allowControl, allowAudio, nextQuality, (name, meta) => {
        if (attemptRef.current !== token) return;
        setDisplayName(name);
        if (meta?.sourceId) seedActiveSourceRef.current(meta.sourceId);
        if (meta?.quality) setQuality(meta.quality);
        setConnectingStep("media");
      }, display);
    } catch (err) {
      if (attemptRef.current !== token) return;
      live?.close();
      const code = err instanceof ProtocolError ? err.code : undefined;
      fail(err instanceof Error ? err.message : t("desktop.ended"), code);
    }
  }, [clearReconnectTimer, direct, canView, canControl, canAudio, session, releaseDragLock]);

  startStreamRef.current = startStream;

  const onFatalReconfigureError = useCallback((message: string, code?: string) => {
    const active = connRef.current;
    connRef.current = null;
    active?.close();
    failActiveRef.current(message, code);
  }, []);

  const reopenForReconfigure = useCallback((
    nextMode: DesktopMode,
    nextQuality: DesktopQuality,
    nextAudio: boolean,
    display?: string,
  ) => startStreamRef.current(nextMode, nextQuality, nextAudio, false, display), []);

  const reconfigure = useDesktopReconfigure({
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
    reopenStream: reopenForReconfigure,
    onFatalError: onFatalReconfigureError,
  });
  resetReconfigureRef.current = reconfigure.resetReconfigure;
  seedActiveSourceRef.current = reconfigure.seedActiveSource;

  useEffect(() => {
    setDesktopLive(phase === "live");
  }, [phase]);

  useEffect(() => () => {
    setDesktopLive(false);
    clearReconnectTimer();
    streamGrantedControlRef.current = false;
    attemptRef.current += 1;
    connRef.current?.close();
    connRef.current = null;
  }, [clearReconnectTimer]);

  useEffect(() => {
    if (hostId && hostId !== lastHostRef.current) {
      lastHostRef.current = hostId;
      waitingForUserRef.current = false;
      autoRetryCountRef.current = 0;
      setReconnectAttempt(0);
      resetReconfigureRef.current(true);
    }
    if (!waitingForUserRef.current) {
      setPhase("preflight");
      setError("");
      setReasonKind(null);
    }
    return () => {
      if (connRef.current?.confirmingEnd) {
        // Replacing the control session loses the pending answer about who stopped sharing.
        stopStream("disconnected", t("desktop.ended"), true);
      } else if (connRef.current || reconnectTimerRef.current) {
        stopStream("preflight");
      }
    };
  }, [hostId, session, direct, stopStream]);

  useEffect(() => {
    const active = connRef.current;
    if (!active || phase !== "live" || stalled || reconnectAttempt === 0) return;
    // A playing event can precede the first frame. Sample the same evidence
    // used for input, and discard any gap while the browser was suspended.
    let healthySince: number | undefined;
    let lastCheck = performance.now();
    let timer: number;
    const check = () => {
      const now = performance.now();
      if (active !== connRef.current) return;
      if (now - lastCheck > 2500) healthySince = undefined;
      lastCheck = now;
      if (document.hidden || !active.hasHealthyPlayback()) {
        healthySince = undefined;
      } else {
        healthySince ??= now;
        if (now - healthySince >= STABLE_PLAYBACK_MS) {
          autoRetryCountRef.current = 0;
          setReconnectAttempt(0);
          return;
        }
      }
      timer = window.setTimeout(check, 1000);
    };
    check();
    return () => window.clearTimeout(timer);
  }, [phase, stalled, reconnectAttempt]);

  useEffect(() => {
    if (!canStart) {
      if (waitingForUserRef.current) {
        setPhase("disconnected");
        return;
      }
      if (connRef.current || phase === "live" || phase === "connecting" || phase === "reconnecting") {
        stopStream("preflight");
      } else if (phase !== "disconnected") {
        setPhase("preflight");
      }
      return;
    }
    if (document.hidden) {
      if (phase === "preflight" && !waitingForUserRef.current) resumeOnVisibleRef.current = true;
      return;
    }
    if (phase === "preflight" && !waitingForUserRef.current && !connRef.current) {
      const nextMode = canControl ? prefs.defaultMode : "view";
      const nextAudio = canAudio && prefs.defaultAudio;
      setMode(nextMode);
      setQuality(prefs.defaultQuality);
      setAudioEnabled(nextAudio);
      void startStream(nextMode, prefs.defaultQuality, nextAudio, true);
    }
  }, [canStart, canControl, canAudio, phase, prefs.defaultMode, prefs.defaultQuality, prefs.defaultAudio, startStream, stopStream]);

  useEffect(() => {
    function releaseInputsOnBlur() {
      releaseDragLock();
      connRef.current?.send({ kind: "release" });
    }
    function pauseForBackground() {
      if (waitingForUserRef.current || connRef.current?.confirmingEnd) return;
      const cur = latestRef.current;
      const wasActive = Boolean(connRef.current || reconnectTimerRef.current || cur.phase === "live" || cur.phase === "connecting" || cur.phase === "reconnecting");
      if (!wasActive) return;
      resumeOnVisibleRef.current = true;
      stopStream("disconnected", t("desktop.ended"), false);
    }
    function resumeFromBackground() {
      if (document.hidden || waitingForUserRef.current) return;
      if (!resumeOnVisibleRef.current) return;
      const cur = latestRef.current;
      if (!cur.canStart) return;
      resumeOnVisibleRef.current = false;
      void startStreamRef.current(cur.effectiveMode, cur.quality, cur.effectiveAudio, true);
    }
    function onVisibility() {
      if (document.hidden) {
        releaseInputsOnBlur();
        pauseForBackground();
      } else {
        resumeFromBackground();
      }
    }
    function onOnline() {
      if (document.hidden || waitingForUserRef.current) return;
      const cur = latestRef.current;
      if (!cur.canStart) return;
      // An online signal can expedite a scheduled retry, but cannot allocate
      // a fresh budget, replace an in-flight open, or revive a final failure.
      if (reconnectTimerRef.current && !connRef.current) {
        void startStreamRef.current(cur.effectiveMode, cur.quality, cur.effectiveAudio, true);
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", pauseForBackground);
    window.addEventListener("pageshow", resumeFromBackground);
    window.addEventListener("online", onOnline);
    window.addEventListener("blur", releaseInputsOnBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", pauseForBackground);
      window.removeEventListener("pageshow", resumeFromBackground);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("blur", releaseInputsOnBlur);
    };
  }, [releaseDragLock, stopStream]);

  useDesktopWakeLock(phase === "live");

  useEffect(() => {
    const onFullscreen = () => {
      setFullscreen(document.fullscreenElement === surfaceRef.current);
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => document.removeEventListener("fullscreenchange", onFullscreen);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (phase !== "live" || effectiveMode !== "control" || stalled || !video) return;
    const splitTouchpad = surface.phonePortrait && prefs.touchMode === "trackpad" && surface.touchUi;
    if (splitTouchpad) return;

    const useTrackpad = surface.touchUi && prefs.touchMode === "trackpad";
    const aim = useTrackpad && ringRef.current ? trackpadAim(video, ringRef.current) : undefined;
    const zoomHooks = !useTrackpad ? directZoomRef?.current : () => zoomRef.current > 1;
    const handler = attachScreenInput(video, sendEvent, useTrackpad, aim, cursorRef.current, zoomHooks);
    inputRef.current = handler;
    return () => {
      const pos = handler.position();
      cursorRef.current = pos;
      setCursor(pos);
      handler.detach();
      aim?.dispose();
      inputRef.current = null;
    };
  }, [phase, effectiveMode, stalled, surface.phonePortrait, surface.touchUi, prefs.touchMode, sendEvent, directZoomRef]);

  useEffect(() => {
    if (phase !== "live" || !connRef.current) return;
    let cancelled = false;
    let timer = 0;
    const intervalMs = activePopover === "stats" ? 1000 : 2000;
    async function pollStats() {
      if (!connRef.current) return;
      try {
        const next = await connRef.current.statistics();
        if (!cancelled && next) setSample(next);
      } catch {
        /* ignore stats read errors */
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void pollStats(), intervalMs);
      }
    }
    void pollStats();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [phase, activePopover]);

  function handleSwitchMode(nextMode: DesktopMode) {
    if (nextMode === "control" && !canControl) return;
    if (nextMode === effectiveMode) return;
    setActivePopover(null);
    if (nextMode === "view") setImeOpen(false);
    if (phase === "live" && streamGrantedControlRef.current) {
      releaseDragLock();
      connRef.current?.send({ kind: "release" });
      setMode(nextMode);
      return;
    }
    setMode(nextMode);
    if (phase === "live" || phase === "connecting") {
      void startStream(nextMode, quality, effectiveAudio, false, reconfigure.preferredDisplayRef.current || undefined);
    }
  }

  function handleToggleDragLock() {
    if (effectiveMode !== "control" || stalled) return;
    if (dragLock) {
      releaseDragLock();
    } else if (sendEvent({ kind: "down", ...cursorRef.current, button: "left" })) {
      setDragLock(true);
    }
  }

  function handleToggleFullscreen() {
    const el = surfaceRef.current;
    if (!el?.requestFullscreen) return;
    void (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen()).catch(() => {});
  }

  function handleRightClick() {
    if (inputRef.current) {
      inputRef.current.rightClick();
      return;
    }
    sendEvent({ kind: "down", ...cursorRef.current, button: "right" });
    sendEvent({ kind: "up", ...cursorRef.current, button: "right" });
  }

  function updateCursor(next: ScreenPoint) {
    cursorRef.current = next;
    setCursor(next);
  }

  function markPlaying() {
    if (!connRef.current || connRef.current.confirmingEnd) return;
    resumeOnVisibleRef.current = false;
    setError("");
    setReasonKind(null);
    setPhase("live");
    if (effectiveAudio && videoRef.current?.muted) setMuted(true);
  }

  const readMacClipboard = useCallback(async (): Promise<string> => {
    const conn = connRef.current;
    if (!conn) throw new ProtocolError("disconnected");
    if (latestRef.current.effectiveMode !== "control") throw new ProtocolError("forbidden");
    return conn.readClipboard();
  }, []);

  const writeMacClipboard = useCallback(async (text: string): Promise<void> => {
    const conn = connRef.current;
    if (!conn) throw new ProtocolError("disconnected");
    if (latestRef.current.effectiveMode !== "control") throw new ProtocolError("forbidden");
    await conn.writeClipboard(text);
  }, []);

  return {
    prefs,
    surfaceRef,
    stageRef,
    videoRef,
    ringRef,
    phase,
    connectingStep,
    reconnectAttempt,
    maxReconnectAttempts: MAX_AUTO_RECONNECT_ATTEMPTS,
    error,
    reasonKind,
    displayName,
    sources: reconfigure.sources,
    sourcesSwitchable: reconfigure.sourcesSwitchable,
    activeSourceId: reconfigure.activeSourceId,
    switchingDisplay: reconfigure.switchingDisplay,
    switchingQuality: reconfigure.switchingQuality,
    reconfigureError: reconfigure.reconfigureError,
    effectiveMode,
    quality,
    effectiveAudio,
    muted,
    setMuted,
    zoom,
    setZoom,
    stalled,
    dragLock,
    imeOpen,
    setImeOpen,
    activePopover,
    setActivePopover,
    fullscreen,
    cursor,
    sample,
    sendEvent,
    stopStream,
    startStream,
    handleSwitchMode,
    handleSelectSource: reconfigure.handleSelectSource,
    handleSwitchQuality: reconfigure.handleSwitchQuality,
    handleToggleAudio: reconfigure.handleToggleAudio,
    handleToggleDragLock,
    handleToggleFullscreen,
    handleRightClick,
    readMacClipboard,
    writeMacClipboard,
    updateCursor,
    markPlaying,
  };
}
