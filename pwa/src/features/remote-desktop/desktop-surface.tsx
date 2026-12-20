import { useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { computerTitle } from "../../lib/computer-catalog";
import { t } from "../../lib/i18n";
import { useComputers, useLiveSession } from "../computers/hooks";
import { useConnection } from "../connection/hooks";
import { useCapabilities } from "../operations/hooks";
import { DesktopHud } from "./desktop-hud";
import { DesktopIme } from "./desktop-ime";
import { useDesktopSurfaceMode } from "./desktop-input-mode";
import { DesktopPopovers, type DesktopPopoverKind } from "./desktop-popovers";
import { DesktopPreflight } from "./desktop-preflight";
import { setTouchMode } from "./desktop-prefs";
import { useDesktopSession } from "./desktop-session";
import { DesktopTopBar } from "./desktop-topbar";
import { DesktopTouchpad } from "./desktop-touchpad";
import { useDesktopZoomGestures, type DirectZoomCallbacks } from "./desktop-zoom-gestures";
import { pictureBox } from "./trackpad-aim";
import "./desktop.scss";

export type DesktopScreenProps = {
  onBack?: () => void;
  onOpenSettings?: () => void;
  onRetryDirect?: () => void;
  onToggleRail?: () => void;
  railCollapsed?: boolean;
  attentionCount?: number;
  onOpenAttention?: () => void;
  onOpenFiles?: () => void;
};

export function DesktopScreen({
  onBack,
  onOpenSettings,
  onRetryDirect,
  onToggleRail,
  railCollapsed,
  attentionCount,
  onOpenAttention,
  onOpenFiles,
}: DesktopScreenProps) {
  const host = useComputers().credential;
  const session = useLiveSession();
  const connectionState = useConnection();
  const caps = useCapabilities().operationCapabilities;
  const surface = useDesktopSurfaceMode();

  const direct = connectionState.sessionTransport === "p2p";
  const canView = caps.view_desktop === true;
  const canControl = caps.control_desktop === true;
  const canAudio = caps.listen_desktop_audio === true;
  const hostName = host ? computerTitle(host) : t("desktop.hostNode");

  const directZoomRef = useRef<DirectZoomCallbacks | undefined>(undefined);
  const ds = useDesktopSession({
    hostId: host?.daemonId,
    session,
    direct,
    canView,
    canControl,
    canAudio,
    surface,
    directZoomRef,
  });

  const isLive = ds.phase === "live";
  const showTouchpad = isLive && surface.phonePortrait && surface.touchUi
    && ds.effectiveMode === "control" && ds.prefs.touchMode === "trackpad";
  const showFloatingHud = isLive && surface.touchUi && !showTouchpad;
  const showTopBar = !(surface.phoneLandscape && showFloatingHud);
  const canGestureZoom = isLive && (showTouchpad || ds.effectiveMode === "view");

  const zoomGestures = useDesktopZoomGestures({
    stageRef: ds.stageRef,
    isLive,
    canGestureZoom,
    showTouchpad,
    zoom: ds.zoom,
    setZoom: ds.setZoom,
    cursor: ds.cursor,
    directZoomRef,
  });

  function togglePopover(kind: DesktopPopoverKind) {
    ds.setActivePopover(prev => (prev === kind ? null : kind));
  }

  function releaseAndNavigate(navigate?: () => void) {
    if (!navigate) return;
    if (isLive) {
      if (ds.dragLock) ds.handleToggleDragLock();
      ds.sendEvent({ kind: "release" });
      ds.setActivePopover(null);
    }
    navigate();
  }

  const handleOpenAttention = () => releaseAndNavigate(onOpenAttention);
  const handleOpenFiles = () => releaseAndNavigate(onOpenFiles);

  const aimStyle = (() => {
    if (!showTouchpad) return undefined;
    const video = ds.videoRef.current;
    const box = video ? pictureBox(video.clientWidth, video.clientHeight, video.videoWidth, video.videoHeight) : null;
    if (box) {
      return { left: `${box.x + ds.cursor.x * box.width}px`, top: `${box.y + ds.cursor.y * box.height}px` };
    }
    return { left: `${ds.cursor.x * 100}%`, top: `${ds.cursor.y * 100}%` };
  })();

  const preflightKind = !canView
    ? "unsupported"
    : !direct || !session?.desktop
      ? "relay"
      : ds.phase === "connecting"
        ? "connecting"
        : ds.phase === "reconnecting"
          ? "reconnecting"
          : ds.phase === "disconnected"
            ? "disconnected"
            : null;

  return (
    <div
      ref={ds.surfaceRef}
      className="rd-surface"
      onKeyDown={event => {
        if (event.key === "Escape" && (ds.activePopover || ds.imeOpen)) {
          ds.setActivePopover(null);
          ds.setImeOpen(false);
        }
      }}
    >
      {showTopBar && (
        <DesktopTopBar
          hostName={hostName}
          displayName={ds.displayName}
          live={isLive}
          stalled={ds.stalled}
          rttMs={ds.sample?.rttMS}
          mode={ds.effectiveMode}
          canControl={canControl}
          audioActive={ds.effectiveAudio}
          muted={ds.muted}
          fullscreen={ds.fullscreen}
          canFullscreen={Boolean(ds.surfaceRef.current?.requestFullscreen)}
          compact={!surface.deskLayout}
          touchUi={surface.touchUi}
          imeOpen={ds.imeOpen}
          railCollapsed={railCollapsed}
          attentionCount={attentionCount}
          activePopover={ds.activePopover}
          onBack={onBack}
          onToggleRail={onToggleRail}
          onOpenAttention={onOpenAttention ? handleOpenAttention : undefined}
          onOpenFiles={onOpenFiles ? handleOpenFiles : undefined}
          onSwitchMode={ds.handleSwitchMode}
          onTogglePopover={togglePopover}
          onToggleIme={() => ds.setImeOpen(prev => !prev)}
          onToggleMute={() => ds.setMuted(prev => !prev)}
          onToggleFullscreen={ds.handleToggleFullscreen}
          onDisconnect={() => ds.stopStream("disconnected", "", true)}
        />
      )}

      <div
        ref={ds.stageRef}
        className="rd-stage"
        onClick={() => {
          if (ds.activePopover) ds.setActivePopover(null);
        }}
      >
        <div
          className={`rd-canvas${zoomGestures.gesturing ? " is-gesturing" : ""}`}
          style={{
            ...(ds.zoom > 1 ? { transform: `scale(${ds.zoom}) translate(${zoomGestures.zoomTx}%, ${zoomGestures.zoomTy}%)` } : {}),
            ...(canGestureZoom ? { touchAction: "none" } : {}),
          }}
          onPointerDown={canGestureZoom ? zoomGestures.handleCanvasPointerDown : undefined}
          onPointerMove={canGestureZoom ? zoomGestures.handleCanvasPointerMove : undefined}
          onPointerUp={canGestureZoom ? zoomGestures.handleCanvasPointerUp : undefined}
          onPointerCancel={canGestureZoom ? event => zoomGestures.clearCanvasPointer(event.pointerId) : undefined}
          onLostPointerCapture={canGestureZoom ? event => zoomGestures.clearCanvasPointer(event.pointerId) : undefined}
        >
          <video
            ref={ds.videoRef}
            className="rd-video"
            style={{ touchAction: ds.effectiveMode === "control" || canGestureZoom ? "none" : "pan-x pan-y" }}
            muted={!ds.effectiveAudio || ds.muted}
            autoPlay
            playsInline
            disablePictureInPicture
            aria-label={t("desktop.screen")}
            tabIndex={isLive && ds.effectiveMode === "control" ? 0 : -1}
            onPlaying={ds.markPlaying}
          />
          {isLive && ds.effectiveMode === "control" && surface.touchUi && (
            <span
              ref={ds.ringRef}
              className={`rd-aim-ring${ds.dragLock ? " is-dragging" : ""}`}
              aria-hidden="true"
              hidden={!showTouchpad}
              style={aimStyle}
            />
          )}
        </div>

        {isLive && ds.zoom > 1 && (
          <div
            className="rd-zoom-minimap"
            role="application"
            aria-label={t("desktop.pan")}
            {...zoomGestures.minimapHandlers}
          >
            <span
              className="rd-zoom-minimap-box"
              style={{
                width: `${zoomGestures.minimap.size}%`,
                height: `${zoomGestures.minimap.size}%`,
                left: `${zoomGestures.minimap.left}%`,
                top: `${zoomGestures.minimap.top}%`,
              }}
            />
          </div>
        )}

        {isLive && ds.effectiveMode === "control" && !surface.touchUi && (
          <div className="rd-kb-hint">{t("desktop.kbHint")}</div>
        )}

        {isLive && ds.stalled && (
          <div className="rd-frozen-veil" role="alert" aria-live="assertive">
            <div className="rd-frozen-pill">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t("desktop.stalledBanner")}</span>
            </div>
          </div>
        )}

        {!isLive && preflightKind && (
          <DesktopPreflight
            kind={preflightKind}
            hostName={hostName}
            connectingStep={ds.connectingStep}
            reconnectAttempt={ds.reconnectAttempt}
            maxReconnectAttempts={ds.maxReconnectAttempts}
            mode={ds.effectiveMode}
            quality={ds.quality}
            error={ds.error}
            reasonKind={ds.reasonKind}
            onReconnect={() => void ds.startStream(ds.effectiveMode, ds.quality, ds.effectiveAudio)}
            onRetryDirect={onRetryDirect}
            onCancel={() => ds.stopStream("disconnected", "", true)}
            onBack={onBack}
            onOpenSettings={onOpenSettings}
          />
        )}

        {showFloatingHud && (
          <DesktopHud
            stageRef={ds.stageRef}
            mode={ds.effectiveMode}
            canControl={canControl}
            touchMode={ds.prefs.touchMode}
            zoom={ds.zoom}
            imeOpen={ds.imeOpen}
            audioActive={ds.effectiveAudio}
            muted={ds.muted}
            rttMs={ds.sample?.rttMS}
            showBackAndPower={surface.phoneLandscape}
            attentionCount={attentionCount}
            activePopover={ds.activePopover}
            onBack={onBack}
            onOpenAttention={onOpenAttention ? handleOpenAttention : undefined}
            onOpenFiles={onOpenFiles ? handleOpenFiles : undefined}
            onToggleMute={() => ds.setMuted(prev => !prev)}
            onTogglePopover={togglePopover}
            onToggleTouchMode={() => setTouchMode(ds.prefs.touchMode === "trackpad" ? "direct" : "trackpad")}
            onRightClick={ds.handleRightClick}
            onToggleIme={() => ds.setImeOpen(prev => !prev)}
            onToggleZoom={zoomGestures.handleToggleZoom}
            onDisconnect={() => ds.stopStream("disconnected", "", true)}
          />
        )}

        <div onClick={event => event.stopPropagation()}>
          <DesktopPopovers
            open={isLive ? ds.activePopover : null}
            sample={ds.sample}
            quality={ds.quality}
            displayName={ds.displayName}
            sources={ds.sources}
            sourcesSwitchable={ds.sourcesSwitchable}
            activeSourceId={ds.activeSourceId}
            switchingDisplay={ds.switchingDisplay}
            switchingQuality={ds.switchingQuality}
            reconfigureError={ds.reconfigureError}
            mode={ds.effectiveMode}
            canControl={canControl}
            audioSupported={canAudio}
            audioEnabled={ds.effectiveAudio}
            onClose={() => ds.setActivePopover(null)}
            onSelectSource={sourceId => void ds.handleSelectSource(sourceId)}
            onSwitchQuality={next => void ds.handleSwitchQuality(next)}
            onSwitchMode={ds.handleSwitchMode}
            onToggleAudio={() => void ds.handleToggleAudio()}
            onSendKey={ds.sendEvent}
            onReadClipboard={ds.readMacClipboard}
            onWriteClipboard={ds.writeMacClipboard}
          />
        </div>

        {isLive && ds.imeOpen && (
          <DesktopIme
            disabled={ds.effectiveMode !== "control" || ds.stalled}
            onSend={ds.sendEvent}
            onClose={() => ds.setImeOpen(false)}
          />
        )}
      </div>

      {showTouchpad && (
        <DesktopTouchpad
          canControl={ds.effectiveMode === "control"}
          stalled={ds.stalled}
          zoom={ds.zoom}
          imeOpen={ds.imeOpen}
          dragLock={ds.dragLock}
          cursor={ds.cursor}
          onCursorMove={ds.updateCursor}
          onSend={ds.sendEvent}
          onToggleIme={() => ds.setImeOpen(prev => !prev)}
          onToggleZoom={zoomGestures.handleToggleZoom}
          onSwitchDirect={() => setTouchMode("direct")}
          onToggleDragLock={ds.handleToggleDragLock}
        />
      )}
    </div>
  );
}
