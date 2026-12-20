import { happy, resetBoardTestDOM } from "../../../test-support/dom";
import { renderReact, unmountReact } from "../../../test-support/react-harness";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { appRoot } from "../../app/dom-root";
import { setLang, t } from "../../lib/i18n";
import { NO_OPERATION_CAPABILITIES } from "../../lib/operations";
import type { PairResult } from "../../lib/protocol/client";
import type { DesktopEvent, DesktopRPC } from "../../lib/protocol/remote-desktop";
import type { LiveSession } from "../../lib/protocol/session-types";
import { attachLiveSession, setComputers, setCredential } from "../computers/catalog-store";
import { setNetworkMode, setPhase, setSessionTransport } from "../connection/connection-store";
import { applyCapabilities } from "../operations/capabilities-store";
import { DESKTOP_PREFS_KEY, setDefaultAudio, setDefaultMode, setDefaultQuality, setTouchMode } from "./desktop-prefs";
import { setDesktopLive } from "./desktop-status";
import { DesktopScreen } from "./desktop-surface";
import { maxPanForZoom, minimapViewport, panFromMinimapPoint } from "./desktop-zoom-gestures";

let savedRTC: unknown;
let savedMS: unknown;
let savedPlay: unknown;
let savedRVC: unknown;
let savedCancelRVC: unknown;
let savedMatchMedia: typeof window.matchMedia;

function installFakeWebRTC(): void {
  const frameCallbackRef: { cb?: VideoFrameRequestCallback } = {};
  class FakePeerConnection extends EventTarget {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription = {
      type: "offer",
      sdp: "v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.10 50000 typ srflx\r\n",
    };
    addTransceiver() { return {}; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    async getStats() { return new Map(); }
    close() { this.connectionState = "closed"; }
  }
  savedRTC = (globalThis as Record<string, unknown>).RTCPeerConnection;
  savedMS = (globalThis as Record<string, unknown>).MediaStream;
  (globalThis as Record<string, unknown>).RTCPeerConnection = FakePeerConnection;
  (globalThis as Record<string, unknown>).MediaStream = happy.MediaStream;

  const proto = happy.HTMLVideoElement.prototype as unknown as Record<string, unknown>;
  savedPlay = proto.play;
  savedRVC = proto.requestVideoFrameCallback;
  savedCancelRVC = proto.cancelVideoFrameCallback;
  proto.play = async function play(this: HTMLVideoElement) {
    Object.defineProperty(this, "videoWidth", { configurable: true, value: 1920 });
    Object.defineProperty(this, "videoHeight", { configurable: true, value: 1080 });
    Object.defineProperty(this, "readyState", { configurable: true, value: 4 });
    frameCallbackRef.cb?.(performance.now(), {
      presentationTime: performance.now(),
      expectedDisplayTime: performance.now(),
      width: 1920,
      height: 1080,
      mediaTime: 0,
      presentedFrames: 1,
      processingDuration: 1,
      rtpTimestamp: 101,
    });
    this.dispatchEvent(new happy.Event("playing"));
  };
  proto.requestVideoFrameCallback = (cb: VideoFrameRequestCallback) => {
    frameCallbackRef.cb = cb;
    return 1;
  };
  proto.cancelVideoFrameCallback = () => {};
}

function uninstallFakeWebRTC(): void {
  const g = globalThis as Record<string, unknown>;
  if (savedRTC === undefined) delete g.RTCPeerConnection;
  else g.RTCPeerConnection = savedRTC;
  if (savedMS === undefined) delete g.MediaStream;
  else g.MediaStream = savedMS;
  const proto = happy.HTMLVideoElement.prototype as unknown as Record<string, unknown>;
  proto.play = savedPlay;
  proto.requestVideoFrameCallback = savedRVC;
  proto.cancelVideoFrameCallback = savedCancelRVC;
}

function installTouchMatchMedia(): void {
  const baseMatch = savedMatchMedia;
  const overridden = (query: string): MediaQueryList => {
    if (query.includes("pointer: fine")) {
      const list = new EventTarget() as MediaQueryList;
      return Object.assign(list, { matches: false, media: query, onchange: null, addListener() {}, removeListener() {} });
    }
    if (query.includes("any-pointer: coarse")) {
      const list = new EventTarget() as MediaQueryList;
      return Object.assign(list, { matches: true, media: query, onchange: null, addListener() {}, removeListener() {} });
    }
    return baseMatch(query);
  };
  window.matchMedia = overridden;
  globalThis.matchMedia = overridden;
}

function pointerEvent(type: string, opts: { clientX?: number; clientY?: number; pointerId?: number; pointerType?: string } = {}) {
  return new happy.PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: opts.pointerId ?? 1,
    pointerType: opts.pointerType ?? "touch",
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
  });
}

function seedDirectTouchSession(events: DesktopEvent[]) {
  const host: PairResult = {
    deviceId: "dev_zoom1234",
    psk: new Uint8Array(32),
    daemonPk: new Uint8Array(32),
    daemonId: "d_zoom123456789012",
    fp: "3".repeat(16),
    relayOrigin: "https://pairfob.com",
    label: "Phone",
    createdAt: 1_700_000_000_000,
    hostname: "MacBook Pro",
    lastSeen: 1_700_000_000_000,
  };
  setComputers([host]);
  setCredential(host);
  setPhase("live");
  setNetworkMode("auto");
  setSessionTransport("p2p");
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES, view_desktop: true, control_desktop: true }, []);
  const desktop = (): DesktopRPC => ({
    async open() { return { sdp: "v=0\r\n", display: "Built-in Retina 16\"" }; },
    async ping() { return { rtp_time: 101, healthy: true }; },
    async input(ev) { events.push(ev); },
    async close() {},
  });
  attachLiveSession({
    desktop,
    isConnected: () => true,
    isChecking: () => false,
    connectionPhase: () => "connected",
    onEvent: () => () => {},
  } as unknown as LiveSession);
}

beforeEach(async () => {
  await resetBoardTestDOM();
  savedMatchMedia = window.matchMedia.bind(window);
  happy.happyDOM.setWindowSize({ width: 390, height: 844 });
  installTouchMatchMedia();
  installFakeWebRTC();
  setLang("zh");
  localStorage.removeItem(DESKTOP_PREFS_KEY);
  setDefaultMode("control");
  setDefaultQuality("balanced");
  setDefaultAudio(false);
  setTouchMode("direct");
  setDesktopLive(false);
});

afterEach(() => {
  act(() => unmountReact());
  uninstallFakeWebRTC();
  window.matchMedia = savedMatchMedia;
  globalThis.matchMedia = savedMatchMedia;
  setDesktopLive(false);
  attachLiveSession(null);
  setComputers([]);
  setCredential(null);
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES }, []);
  localStorage.removeItem(DESKTOP_PREFS_KEY);
});

test("minimap math maps viewport edges symmetrically across zoom levels", () => {
  expect(maxPanForZoom(1)).toBe(0);
  expect(maxPanForZoom(2)).toBe(25);
  expect(panFromMinimapPoint(2, 0.5, 0.5)).toEqual({ x: 0, y: 0 });
  expect(panFromMinimapPoint(2, 0, 0)).toEqual({ x: 25, y: 25 });
  expect(panFromMinimapPoint(2, 1, 1)).toEqual({ x: -25, y: -25 });
  expect(minimapViewport(2, 25, 25)).toEqual({ size: 50, left: 0, top: 0 });
  expect(minimapViewport(2, -25, -25)).toEqual({ size: 50, left: 50, top: 50 });
});

test("direct-tap control mode supports 2-finger pinch zoom, zoomed 2-finger pan, 1-finger tap while zoomed, 1x scroll, and interactive minimap", async () => {
  const events: DesktopEvent[] = [];
  seedDirectTouchSession(events);

  await act(async () => {
    renderReact(<DesktopScreen />);
    await new Promise(done => setTimeout(done, 25));
  });

  const stage = appRoot().querySelector<HTMLElement>(".rd-stage")!;
  const canvas = appRoot().querySelector<HTMLElement>(".rd-canvas")!;
  const video = appRoot().querySelector<HTMLVideoElement>("video.rd-video")!;
  const box = { left: 0, top: 0, width: 390, height: 300, right: 390, bottom: 300, x: 0, y: 0, toJSON() {} };
  stage.getBoundingClientRect = () => box;
  video.getBoundingClientRect = () => box;
  video.setPointerCapture = () => {};

  // 1) At 1x in direct-tap mode, 2-finger parallel drag sends remote scroll (coalesced on rAF)
  await act(async () => {
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 1, clientX: 150, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 2, clientX: 210, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 1, clientX: 150, clientY: 130 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 2, clientX: 210, clientY: 130 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 1, clientX: 150, clientY: 130 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 2, clientX: 210, clientY: 130 }));
    await new Promise(done => setTimeout(done, 30));
  });
  expect(events.splice(0).map(e => e.kind)).toEqual(["scroll"]);
  expect(appRoot().querySelector(".rd-zoom-minimap")).toBeNull();

  // 2) 2-finger pinch zooms smoothly from 1x to 2x with ZERO stray remote clicks/scrolls
  act(() => {
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 3, clientX: 140, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 4, clientX: 240, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 3, clientX: 90, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 4, clientX: 290, clientY: 150 }));
  });
  expect(canvas.classList.contains("is-gesturing")).toBeTrue();
  expect(canvas.style.transform).toContain("scale(2)");
  act(() => {
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 3, clientX: 90, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 4, clientX: 290, clientY: 150 }));
  });
  expect(canvas.classList.contains("is-gesturing")).toBeFalse();
  expect(events).toEqual([]);

  const minimap = appRoot().querySelector<HTMLElement>(".rd-zoom-minimap")!;
  expect(minimap).not.toBeNull();
  expect(minimap.getAttribute("aria-label")).toBe(t("desktop.pan"));

  // 3) While zoomed (2x), 2-finger drag pans the viewport with ZERO remote scroll events
  act(() => {
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 5, clientX: 150, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 6, clientX: 230, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 5, clientX: 200, clientY: 180 }));
    video.dispatchEvent(pointerEvent("pointermove", { pointerId: 6, clientX: 280, clientY: 180 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 5, clientX: 200, clientY: 180 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 6, clientX: 280, clientY: 180 }));
  });
  expect(events).toEqual([]);
  expect(canvas.style.transform).not.toContain("translate(0%, 0%)");

  // 4) Interactive minimap click & drag jumps viewport to corner without sending remote events
  minimap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 80, height: 48, right: 80, bottom: 48, x: 0, y: 0, toJSON() {} });
  act(() => {
    minimap.dispatchEvent(pointerEvent("pointerdown", { pointerId: 7, clientX: 0, clientY: 0 }));
    minimap.dispatchEvent(pointerEvent("pointerup", { pointerId: 7, clientX: 0, clientY: 0 }));
  });
  expect(canvas.style.transform).toContain("translate(25%, 25%)");
  act(() => {
    minimap.dispatchEvent(pointerEvent("pointerdown", { pointerId: 8, clientX: 0, clientY: 0 }));
    minimap.dispatchEvent(pointerEvent("pointermove", { pointerId: 8, clientX: 80, clientY: 48 }));
    minimap.dispatchEvent(pointerEvent("pointerup", { pointerId: 8, clientX: 80, clientY: 48 }));
  });
  expect(canvas.style.transform).toContain("translate(-25%, -25%)");
  expect(events).toEqual([]);

  // 5) 1-finger tap while zoomed still sends remote click cleanly
  act(() => {
    video.dispatchEvent(pointerEvent("pointerdown", { pointerId: 9, clientX: 195, clientY: 150 }));
    video.dispatchEvent(pointerEvent("pointerup", { pointerId: 9, clientX: 195, clientY: 150 }));
  });
  expect(events.map(e => e.kind)).toEqual(["down", "up"]);
});
