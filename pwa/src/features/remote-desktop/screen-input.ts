import type { DesktopEvent } from "../../lib/protocol/remote-desktop";
import type { DirectZoomCallbacks } from "./desktop-zoom-gestures";
import { pictureBox, type ScreenPoint } from "./trackpad-aim";

function eventModifiers(e: KeyboardEvent): number {
  return (e.shiftKey ? 1 : 0) + (e.ctrlKey ? 2 : 0) + (e.altKey ? 4 : 0) + (e.metaKey ? 8 : 0);
}

type Button = "left" | "right" | "middle";

const HARDWARE_KEY_CODES = new Set([
  "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG", "KeyH", "KeyI", "KeyJ",
  "KeyK", "KeyL", "KeyM", "KeyN", "KeyO", "KeyP", "KeyQ", "KeyR", "KeyS", "KeyT",
  "KeyU", "KeyV", "KeyW", "KeyX", "KeyY", "KeyZ",
  "Digit0", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9",
  "Equal", "Minus", "BracketRight", "BracketLeft", "Quote", "Semicolon", "Backslash", "IntlBackslash",
  "IntlRo", "IntlYen",
  "Comma", "Slash", "Period", "Enter", "Tab", "Space", "Backquote", "Backspace", "Escape",
  "MetaRight", "MetaLeft", "ShiftLeft", "CapsLock", "AltLeft", "ControlLeft",
  "ShiftRight", "AltRight", "ControlRight",
  "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4", "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
  "NumpadDecimal", "NumpadMultiply", "NumpadAdd", "NumLock", "NumpadDivide", "NumpadEnter",
  "NumpadSubtract", "NumpadEqual", "NumpadComma",
  "Home", "PageUp", "Delete", "End", "PageDown",
  "ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
]);

const MODIFIER_KEY_CODES = new Set([
  "MetaRight", "MetaLeft", "ShiftLeft", "CapsLock", "AltLeft", "ControlLeft",
  "ShiftRight", "AltRight", "ControlRight",
]);

/** Convert the contained video, including portrait displays, into host coordinates. */
export function screenPoint(rect: DOMRect, width: number, height: number, x: number, y: number, clamp = false): ScreenPoint | null {
  const box = pictureBox(rect.width, rect.height, width, height);
  if (!box) return null;
  const nx = (x - rect.left - box.x) / box.width;
  const ny = (y - rect.top - box.y) / box.height;
  if (!clamp && (nx < 0 || nx > 1 || ny < 0 || ny > 1)) return null;
  return { x: Math.max(0, Math.min(1, nx)), y: Math.max(0, Math.min(1, ny)) };
}

export function attachScreenInput(
  video: HTMLVideoElement,
  send: (event: DesktopEvent) => boolean,
  trackpad: boolean,
  aim?: { show(point: ScreenPoint): void; hide(): void },
  initial: ScreenPoint = { x: 0.5, y: 0.5 },
  zoomOrIsZoomed?: DirectZoomCallbacks | (() => boolean),
) {
  const zoomGestures = typeof zoomOrIsZoomed === "object" && zoomOrIsZoomed !== null ? zoomOrIsZoomed : undefined;
  const isZoomed = typeof zoomOrIsZoomed === "function" ? zoomOrIsZoomed : undefined;
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let cursor = initial;
  let button: Button | null = null;
  let dragTimer: ReturnType<typeof setTimeout> | undefined;
  let moved = false, multi = false;
  let twoFingerMode: "undecided" | "pinch" | "pan" | "scroll" = "undecided";
  let pinchStartDist = 0;
  let pinchStartMid = { x: 0, y: 0 };
  let lastTwoFingerMid = { x: 0, y: 0 };
  const twoFingerMoved = new Set<number>();
  const touches = new Map<number, { x: number; y: number }>();
  const heldCodes = new Set<string>();
  let origin = { x: 0, y: 0 };
  const point = (e: MouseEvent, clamp = false) => screenPoint(video.getBoundingClientRect(),
    video.videoWidth, video.videoHeight, e.clientX, e.clientY, clamp);
  const release = () => {
    clearTimeout(dragTimer);
    if (button) send({ kind: "up", ...cursor, button });
    button = null;
  };
  const endTwoFinger = () => {
    if (twoFingerMode === "pinch") zoomGestures?.onPinchEnd();
    else if (twoFingerMode === "pan") zoomGestures?.onPanEnd();
    twoFingerMode = "undecided";
    twoFingerMoved.clear();
  };
  const down = (b: Button, predict = false) => {
    if (!send({ kind: "down", ...cursor, button: b })) return;
    button = b;
    if (predict) aim?.show(cursor);
  };
  const scroll = (n: number) => Math.max(-1500, Math.min(1500, Math.round(n)));
  video.addEventListener("contextmenu", e => e.preventDefault(), options);
  video.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch") aim?.hide();
    const pt = point(e);
    if (!pt && !(e.pointerType === "touch" && (trackpad || (touches.size >= 1 && zoomGestures)))) return;
    video.setPointerCapture(e.pointerId);
    if (e.pointerType !== "touch") {
      if (!pt) return;
      video.focus({ preventScroll: true });
      release(); cursor = pt; down(e.button === 2 ? "right" : e.button === 1 ? "middle" : "left"); return;
    }
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size > 1) {
      multi = true;
      release();
      aim?.hide();
      if (!trackpad && zoomGestures && touches.size === 2) {
        const [a, b] = [...touches.values()];
        pinchStartDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
        pinchStartMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        lastTwoFingerMid = { ...pinchStartMid };
        twoFingerMode = "undecided";
        twoFingerMoved.clear();
      }
      return;
    }
    origin = { x: e.clientX, y: e.clientY }; moved = false; multi = false;
    if (!trackpad && pt) cursor = pt;
    dragTimer = setTimeout(() => down("left", trackpad), 420);
  }, options);
  video.addEventListener("pointermove", e => {
    if (e.pointerType !== "touch") {
      aim?.hide();
      const pt = point(e, !!button); if (pt) { cursor = pt; send({ kind: "move", ...pt }); }
      return;
    }
    const last = touches.get(e.pointerId); if (!last) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const dx = e.clientX - last.x, dy = e.clientY - last.y;
    if (multi) {
      if (touches.size >= 2) {
        if (!trackpad && zoomGestures) {
          twoFingerMoved.add(e.pointerId);
          const [a, b] = [...touches.values()];
          const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const pinchThreshold = twoFingerMoved.size >= 2 ? 12 : 24;
          if (twoFingerMode === "undecided") {
            const distDelta = Math.abs(dist - pinchStartDist);
            const midShift = Math.hypot(mid.x - pinchStartMid.x, mid.y - pinchStartMid.y);
            if (distDelta > pinchThreshold) {
              twoFingerMode = "pinch";
              zoomGestures.onPinchStart();
            } else if (zoomGestures.getZoom() > 1.05) {
              if (midShift > 4) {
                twoFingerMode = "pan";
                zoomGestures.onPanStart();
              }
            } else if (midShift > 4) {
              twoFingerMode = "scroll";
            }
          } else if (twoFingerMode === "pan" && Math.abs(dist - pinchStartDist) > (twoFingerMoved.size >= 2 ? 18 : 28)) {
            zoomGestures.onPanEnd();
            pinchStartDist = dist;
            pinchStartMid = { ...mid };
            twoFingerMode = "pinch";
            zoomGestures.onPinchStart();
          }

          if (twoFingerMode === "pinch") {
            zoomGestures.onPinchMove(dist / pinchStartDist, mid.x - pinchStartMid.x, mid.y - pinchStartMid.y);
            lastTwoFingerMid = mid;
          } else if (twoFingerMode === "pan") {
            zoomGestures.onPanMove(mid.x - lastTwoFingerMid.x, mid.y - lastTwoFingerMid.y);
            lastTwoFingerMid = mid;
          } else if (twoFingerMode === "scroll") {
            send({ kind: "scroll", ...cursor, dx: scroll(-dx / touches.size), dy: scroll(-dy / touches.size) });
            lastTwoFingerMid = mid;
          }
          return;
        }
        if (!isZoomed?.()) {
          send({ kind: "scroll", ...cursor, dx: scroll(-dx / touches.size), dy: scroll(-dy / touches.size) });
        }
      }
      return;
    }
    if (Math.hypot(e.clientX-origin.x, e.clientY-origin.y) > 4) { moved = true; clearTimeout(dragTimer); }
    if (trackpad) {
      const rect = video.getBoundingClientRect();
      const box = pictureBox(rect.width, rect.height, video.videoWidth, video.videoHeight);
      if (!box || (!dx && !dy)) return;
      const next = { x: Math.max(0, Math.min(1, cursor.x + dx / box.width)),
        y: Math.max(0, Math.min(1, cursor.y + dy / box.height)) };
      if (send({ kind: "move", ...next })) { cursor = next; aim?.show(next); }
      return;
    } else {
      if (!moved && !button) return;
      if (!button) down("left");
      cursor = point(e, true) ?? cursor;
    }
    send({ kind: "move", ...cursor });
  }, options);
  video.addEventListener("pointerup", e => {
    if (e.pointerType === "touch") {
      if (!touches.delete(e.pointerId)) return;
      if (touches.size < 2) endTwoFinger();
    }
    if (e.pointerType === "touch" && !multi && !moved && !button) down("left", trackpad);
    if (e.pointerType !== "touch" || !trackpad) cursor = point(e, true) ?? cursor;
    release();
  }, options);
  const cancel = () => { touches.clear(); multi = true; endTwoFinger(); release(); aim?.hide(); };
  const releaseKeys = () => {
    if (!heldCodes.size) return;
    heldCodes.clear();
    send({ kind: "release" });
  };
  const releaseAll = () => { cancel(); releaseKeys(); };
  video.addEventListener("pointercancel", cancel, options);
  video.addEventListener("lostpointercapture", e => { if (touches.has(e.pointerId) || button) cancel(); }, options);
  video.addEventListener("blur", releaseAll, options);
  if (typeof window !== "undefined") window.addEventListener("blur", releaseAll, options);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => { if (document.hidden) releaseAll(); }, options);
  }
  video.addEventListener("wheel", e => {
    const pt = point(e); if (!pt) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? video.clientHeight : 1;
    send({ kind: "scroll", ...pt, dx: scroll(e.deltaX * scale), dy: scroll(e.deltaY * scale) });
  }, { ...options, passive: false });
  video.addEventListener("keydown", e => {
    if (e.isComposing || e.keyCode === 229 || ["Dead", "Process", "Unidentified"].includes(e.key)) return;
    // Keep a keyboard-only route out of the captured screen.
    if (e.key === "Tab" && e.shiftKey) return;
    e.preventDefault();
    const modifiers = eventModifiers(e);
    if (e.code && HARDWARE_KEY_CODES.has(e.code)) {
      if (MODIFIER_KEY_CODES.has(e.code)) {
        if (e.repeat || heldCodes.has(e.code)) return;
      } else if (!e.repeat && heldCodes.has(e.code)) {
        return;
      }
      const printable = e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey ? e.key : undefined;
      const event: DesktopEvent = printable
        ? { kind: "keydown", code: e.code, modifiers, text: printable }
        : { kind: "keydown", code: e.code, modifiers };
      if (send(event)) heldCodes.add(e.code);
      return;
    }
    if (e.repeat) return;
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) send({ kind: "text", text: e.key });
    else if (e.code && e.code.length <= 32) send({ kind: "key", code: e.code, modifiers });
  }, options);
  const handleKeyUp = (e: KeyboardEvent) => {
    if (!e.code || !heldCodes.delete(e.code)) return;
    e.preventDefault();
    const modifiers = eventModifiers(e);
    send({ kind: "keyup", code: e.code, modifiers });
    // macOS browsers swallow keyup for non-modifier keys released while Command is held.
    if (e.code === "MetaLeft" || e.code === "MetaRight") {
      for (const code of [...heldCodes]) {
        if (MODIFIER_KEY_CODES.has(code)) continue;
        heldCodes.delete(code);
        send({ kind: "keyup", code, modifiers });
      }
    }
  };
  video.addEventListener("keyup", handleKeyUp, options);
  if (typeof window !== "undefined") window.addEventListener("keyup", handleKeyUp, options);
  return {
    position: () => cursor,
    rightClick() { send({ kind: "down", ...cursor, button: "right" }); send({ kind: "up", ...cursor, button: "right" }); },
    detach() { releaseAll(); controller.abort(); },
  };
}
