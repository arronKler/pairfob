import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { ScreenPoint } from "./trackpad-aim";

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 3.5;
export const DOUBLE_TAP_ZOOM = 2.5;

const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST_PX = 36;

type GesturePointer = {
  x: number;
  y: number;
  startX: number;
  startY: number;
};

export type DirectZoomCallbacks = {
  getZoom(): number;
  onPinchStart(): void;
  onPinchMove(scaleRatio: number, mdx: number, mdy: number): void;
  onPinchEnd(): void;
  onPanStart(): void;
  onPanMove(dx: number, dy: number): void;
  onPanEnd(): void;
};

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function maxPanForZoom(zoom: number): number {
  return zoom > 1 ? ((zoom - 1) / (2 * zoom)) * 100 : 0;
}

export function minimapViewport(zoom: number, zoomTx: number, zoomTy: number) {
  const maxPan = maxPanForZoom(zoom);
  const size = zoom > 1 ? 100 / zoom : 50;
  const left = zoom > 1 ? clamp(maxPan - zoomTx, 0, 100 - size) : 0;
  const top = zoom > 1 ? clamp(maxPan - zoomTy, 0, 100 - size) : 0;
  return { size, left, top };
}

export function panFromMinimapPoint(zoom: number, nx: number, ny: number): ScreenPoint {
  const maxPan = maxPanForZoom(zoom);
  return {
    x: clamp((0.5 - clamp(nx, 0, 1)) * 100, -maxPan, maxPan),
    y: clamp((0.5 - clamp(ny, 0, 1)) * 100, -maxPan, maxPan),
  };
}

export function panAfterPixelDelta(
  zoom: number,
  basePan: ScreenPoint,
  dx: number,
  dy: number,
  stageW: number,
  stageH: number,
): ScreenPoint {
  const maxPan = maxPanForZoom(zoom);
  return {
    x: clamp(basePan.x + (dx / (stageW * zoom)) * 100, -maxPan, maxPan),
    y: clamp(basePan.y + (dy / (stageH * zoom)) * 100, -maxPan, maxPan),
  };
}

export function pinchZoomAndPan(
  startZoom: number,
  startPan: ScreenPoint,
  startDist: number,
  currentDist: number,
  mdx: number,
  mdy: number,
  stageW: number,
  stageH: number,
): { zoom: number; pan: ScreenPoint } {
  const nextZoom = clamp(startZoom * (currentDist / Math.max(1e-3, startDist)), MIN_ZOOM, MAX_ZOOM);
  const nextMaxPan = maxPanForZoom(nextZoom);
  return {
    zoom: nextZoom,
    pan: {
      x: clamp(startPan.x + (mdx / (stageW * nextZoom)) * 100, -nextMaxPan, nextMaxPan),
      y: clamp(startPan.y + (mdy / (stageH * nextZoom)) * 100, -nextMaxPan, nextMaxPan),
    },
  };
}

type UseDesktopZoomGesturesArgs = {
  stageRef: React.RefObject<HTMLDivElement | null>;
  isLive: boolean;
  canGestureZoom: boolean;
  showTouchpad: boolean;
  zoom: number;
  setZoom: (next: number) => void;
  cursor: ScreenPoint;
  directZoomRef: React.RefObject<DirectZoomCallbacks | undefined>;
};

export function useDesktopZoomGestures({
  stageRef,
  isLive,
  canGestureZoom,
  showTouchpad,
  zoom,
  setZoom,
  cursor,
  directZoomRef,
}: UseDesktopZoomGesturesArgs) {
  const [pan, setPan] = useState<ScreenPoint>({ x: 0, y: 0 });
  const [manualPan, setManualPan] = useState(false);
  const [gesturing, setGesturing] = useState(false);

  const gesturePointersRef = useRef<Map<number, GesturePointer>>(new Map());
  const pinchStartRef = useRef<{ dist: number; zoom: number; pan: ScreenPoint; midX: number; midY: number } | null>(null);
  const directPinchStartRef = useRef<{ zoom: number; pan: ScreenPoint } | null>(null);
  const hadPinchRef = useRef(false);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const minimapDraggingRef = useRef(false);

  const maxPan = maxPanForZoom(zoom);
  const followTx = zoom > 1 ? clamp((0.5 - cursor.x) * 2 * maxPan, -maxPan, maxPan) : 0;
  const followTy = zoom > 1 ? clamp((0.5 - cursor.y) * 2 * maxPan, -maxPan, maxPan) : 0;
  const zoomTx = zoom > 1 ? (showTouchpad && !manualPan ? followTx : clamp(pan.x, -maxPan, maxPan)) : 0;
  const zoomTy = zoom > 1 ? (showTouchpad && !manualPan ? followTy : clamp(pan.y, -maxPan, maxPan)) : 0;
  const minimap = minimapViewport(zoom, zoomTx, zoomTy);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const setZoomRef = useRef(setZoom);
  setZoomRef.current = setZoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const manualPanRef = useRef(manualPan);
  manualPanRef.current = manualPan;
  const activePanRef = useRef<ScreenPoint>({ x: zoomTx, y: zoomTy });
  activePanRef.current = { x: zoomTx, y: zoomTy };

  function stageSize() {
    const rect = stageRef.current?.getBoundingClientRect();
    return {
      w: rect && rect.width > 0 ? rect.width : 390,
      h: rect && rect.height > 0 ? rect.height : 300,
    };
  }

  function resetPan() {
    const zero = { x: 0, y: 0 };
    panRef.current = zero;
    manualPanRef.current = false;
    setPan(zero);
    setManualPan(false);
  }

  useEffect(() => {
    if (!isLive || zoom <= 1) {
      const zero = { x: 0, y: 0 };
      panRef.current = zero;
      manualPanRef.current = false;
      directPinchStartRef.current = null;
      minimapDraggingRef.current = false;
      setPan(zero);
      setManualPan(false);
      setGesturing(false);
    }
  }, [isLive, zoom]);

  useEffect(() => {
    if (!canGestureZoom) {
      gesturePointersRef.current.clear();
      pinchStartRef.current = null;
      hadPinchRef.current = false;
      lastTapRef.current = null;
    }
  }, [canGestureZoom]);

  const stableDirectZoom = useRef<DirectZoomCallbacks | null>(null);
  if (!stableDirectZoom.current) {
    stableDirectZoom.current = {
      getZoom: () => zoomRef.current,
      onPinchStart() {
        directPinchStartRef.current = { zoom: zoomRef.current, pan: { ...activePanRef.current } };
        setGesturing(true);
      },
      onPinchMove(scaleRatio: number, mdx: number, mdy: number) {
        const start = directPinchStartRef.current ?? { zoom: zoomRef.current, pan: { ...activePanRef.current } };
        directPinchStartRef.current = start;
        const { w, h } = stageSize();
        const next = pinchZoomAndPan(start.zoom, start.pan, 1, scaleRatio, mdx, mdy, w, h);
        zoomRef.current = next.zoom;
        panRef.current = next.pan;
        manualPanRef.current = true;
        setZoomRef.current(next.zoom);
        setManualPan(true);
        setPan(next.pan);
      },
      onPinchEnd() {
        directPinchStartRef.current = null;
        setGesturing(false);
        if (zoomRef.current < 1.08) {
          zoomRef.current = 1;
          setZoomRef.current(1);
          resetPan();
        }
      },
      onPanStart() {
        setGesturing(true);
      },
      onPanMove(dx: number, dy: number) {
        if (zoomRef.current <= 1) return;
        const { w, h } = stageSize();
        const base = manualPanRef.current ? panRef.current : activePanRef.current;
        const nextPan = panAfterPixelDelta(zoomRef.current, base, dx, dy, w, h);
        panRef.current = nextPan;
        manualPanRef.current = true;
        setManualPan(true);
        setPan(nextPan);
      },
      onPanEnd() {
        setGesturing(false);
      },
    };
  }
  directZoomRef.current = stableDirectZoom.current;

  function handleToggleZoom() {
    resetPan();
    const next = zoom > 1 ? 1 : 2;
    zoomRef.current = next;
    setZoom(next);
  }

  function handleCanvasPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!canGestureZoom) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const pointers = gesturePointersRef.current;
    pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
    });
    if (pointers.size === 2) {
      hadPinchRef.current = true;
      lastTapRef.current = null;
      const [first, second] = [...pointers.values()];
      pinchStartRef.current = {
        dist: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
        zoom: zoomRef.current,
        pan: { ...activePanRef.current },
        midX: (first.x + second.x) / 2,
        midY: (first.y + second.y) / 2,
      };
      setGesturing(true);
    }
  }

  function handleCanvasPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!canGestureZoom) return;
    const pointers = gesturePointersRef.current;
    const prev = pointers.get(event.pointerId);
    if (!prev) return;
    const dx = event.clientX - prev.x;
    const dy = event.clientY - prev.y;
    pointers.set(event.pointerId, { ...prev, x: event.clientX, y: event.clientY });

    const { w: stageW, h: stageH } = stageSize();

    if (pointers.size >= 2 && pinchStartRef.current) {
      const [first, second] = [...pointers.values()];
      const dist = Math.max(1, Math.hypot(second.x - first.x, second.y - first.y));
      const mdx = (first.x + second.x) / 2 - pinchStartRef.current.midX;
      const mdy = (first.y + second.y) / 2 - pinchStartRef.current.midY;
      const next = pinchZoomAndPan(
        pinchStartRef.current.zoom,
        pinchStartRef.current.pan,
        pinchStartRef.current.dist,
        dist,
        mdx,
        mdy,
        stageW,
        stageH,
      );
      zoomRef.current = next.zoom;
      panRef.current = next.pan;
      manualPanRef.current = true;
      setZoom(next.zoom);
      setManualPan(true);
      setPan(next.pan);
      return;
    }

    if (pointers.size === 1 && !hadPinchRef.current && zoomRef.current > 1) {
      if (Math.hypot(event.clientX - prev.startX, event.clientY - prev.startY) <= 4) return;
      setGesturing(true);
      const base = manualPanRef.current ? panRef.current : activePanRef.current;
      const nextPan = panAfterPixelDelta(zoomRef.current, base, dx, dy, stageW, stageH);
      panRef.current = nextPan;
      manualPanRef.current = true;
      setManualPan(true);
      setPan(nextPan);
    }
  }

  function handleCanvasPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = gesturePointersRef.current;
    const prev = pointers.get(event.pointerId);
    if (!prev) return;
    pointers.delete(event.pointerId);

    if (pointers.size < 2 && pinchStartRef.current) {
      pinchStartRef.current = null;
      if (zoomRef.current < 1.08) {
        zoomRef.current = 1;
        setZoom(1);
        resetPan();
      }
    }
    if (pointers.size > 0) return;

    setGesturing(false);
    const wasPinch = hadPinchRef.current;
    hadPinchRef.current = false;
    const totalMoved = Math.hypot(event.clientX - prev.startX, event.clientY - prev.startY);
    if (!canGestureZoom || wasPinch || totalMoved >= 12) return;

    const now = Date.now();
    const last = lastTapRef.current;
    if (last && now - last.at <= DOUBLE_TAP_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < DOUBLE_TAP_DIST_PX) {
      lastTapRef.current = null;
      resetPan();
      const next = zoomRef.current > 1 ? 1 : DOUBLE_TAP_ZOOM;
      zoomRef.current = next;
      setZoom(next);
    } else {
      lastTapRef.current = { at: now, x: event.clientX, y: event.clientY };
    }
  }

  function clearCanvasPointer(pointerId: number) {
    const pointers = gesturePointersRef.current;
    if (!pointers.has(pointerId)) return;
    pointers.delete(pointerId);
    if (pointers.size < 2) pinchStartRef.current = null;
    if (pointers.size === 0) {
      hadPinchRef.current = false;
      setGesturing(false);
    }
  }

  function movePanFromMinimap(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (event.clientX - rect.left) / rect.width;
    const ny = (event.clientY - rect.top) / rect.height;
    const nextPan = panFromMinimapPoint(zoomRef.current, nx, ny);
    panRef.current = nextPan;
    manualPanRef.current = true;
    setManualPan(true);
    setPan(nextPan);
  }

  const minimapHandlers = {
    onClick(event: React.MouseEvent<HTMLDivElement>) {
      event.stopPropagation();
    },
    onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
      event.stopPropagation();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      minimapDraggingRef.current = true;
      setGesturing(true);
      movePanFromMinimap(event);
    },
    onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
      if (!minimapDraggingRef.current) return;
      event.stopPropagation();
      movePanFromMinimap(event);
    },
    onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
      if (!minimapDraggingRef.current) return;
      event.stopPropagation();
      minimapDraggingRef.current = false;
      setGesturing(false);
    },
    onPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
      if (!minimapDraggingRef.current) return;
      event.stopPropagation();
      minimapDraggingRef.current = false;
      setGesturing(false);
    },
    onLostPointerCapture() {
      if (!minimapDraggingRef.current) return;
      minimapDraggingRef.current = false;
      setGesturing(false);
    },
  };

  return {
    zoomTx,
    zoomTy,
    minimap,
    gesturing,
    handleToggleZoom,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    clearCanvasPointer,
    minimapHandlers,
  };
}
