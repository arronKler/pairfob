import { happy, resetBoardTestDOM } from "../../../test-support/dom";
import { renderReact, unmountReact } from "../../../test-support/react-harness";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { appRoot } from "../../app/dom-root";
import { setLang, t } from "../../lib/i18n";
import { NO_OPERATION_CAPABILITIES } from "../../lib/operations";
import type { PairResult } from "../../lib/protocol/client";
import { ProtocolError } from "../../lib/protocol/errors";
import type {
  DesktopEvent,
  DesktopQuality,
  DesktopRPC,
  DesktopSource,
  DesktopSourcesResult,
} from "../../lib/protocol/remote-desktop";
import type { LiveSession } from "../../lib/protocol/session-types";
import { attachLiveSession, setComputers, setCredential } from "../computers/catalog-store";
import { setNetworkMode, setPhase, setSessionTransport } from "../connection/connection-store";
import { applyCapabilities } from "../operations/capabilities-store";
import { DESKTOP_PREFS_KEY, setDefaultAudio, setDefaultMode, setDefaultQuality, setTouchMode } from "./desktop-prefs";
import { getDesktopLive, setDesktopLive } from "./desktop-status";
import { DesktopScreen } from "./desktop-surface";

type ReconfigureCtrl = {
  openCalls: Array<{ control: boolean; audio: boolean; quality: DesktopQuality; display?: string }>;
  closeCalls: number;
  inputEvents: DesktopEvent[];
  sourcesResult: DesktopSourcesResult | null;
  selectSourceCalls: string[];
  selectSourceError: Error | null;
  setQualityCalls: Array<{ quality?: DesktopQuality; audio?: boolean }>;
  setQualityError: Error | null;
  activeSourceId: string;
  activeQuality: DesktopQuality;
  activeAudio: boolean;
};

let savedRTC: unknown;
let savedMS: unknown;
let savedPlay: unknown;
let savedRVC: unknown;
let savedCancelRVC: unknown;
let savedMatchMedia: typeof window.matchMedia;
let savedScreenDesc: PropertyDescriptor | undefined;
let pointerState = { fine: true, coarse: false };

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

function installPointerMatchMedia(): void {
  const baseMatch = savedMatchMedia;
  const overridden = (query: string): MediaQueryList => {
    if (query.includes("pointer: fine")) {
      const list = new EventTarget() as MediaQueryList;
      return Object.assign(list, { get matches() { return pointerState.fine; }, media: query, onchange: null, addListener() {}, removeListener() {} });
    }
    if (query.includes("any-pointer: coarse")) {
      const list = new EventTarget() as MediaQueryList;
      return Object.assign(list, { get matches() { return pointerState.coarse; }, media: query, onchange: null, addListener() {}, removeListener() {} });
    }
    return baseMatch(query);
  };
  window.matchMedia = overridden;
  globalThis.matchMedia = overridden;
}

function createFakeSession(ctrl: ReconfigureCtrl): LiveSession {
  const desktop = (): DesktopRPC => ({
    async open(_sdp, control, audio, quality, display) {
      ctrl.openCalls.push({ control, audio, quality, ...(display ? { display } : {}) });
      ctrl.activeQuality = quality;
      ctrl.activeAudio = audio;
      const src = ctrl.sourcesResult?.sources.find(s => s.id === (display || ctrl.activeSourceId))
        ?? ctrl.sourcesResult?.sources[0];
      if (src) ctrl.activeSourceId = src.id;
      return {
        sdp: "v=0\r\n",
        display: src?.name ?? "Built-in Retina",
        ...(src ? { source_id: src.id } : {}),
        quality,
      };
    },
    async ping() { return { rtp_time: 101, healthy: true }; },
    async input(event) { ctrl.inputEvents.push(event); },
    async close() { ctrl.closeCalls += 1; },
    async sources() {
      if (!ctrl.sourcesResult) throw new ProtocolError("unsupported", "no sources");
      return {
        switchable: ctrl.sourcesResult.switchable,
        sources: ctrl.sourcesResult.sources.map(s => ({ ...s, active: s.id === ctrl.activeSourceId })),
      };
    },
    async selectSource(sourceId) {
      ctrl.selectSourceCalls.push(sourceId);
      if (ctrl.selectSourceError) {
        const err = ctrl.selectSourceError;
        ctrl.selectSourceError = null;
        throw err;
      }
      const target = ctrl.sourcesResult?.sources.find(s => s.id === sourceId)!;
      ctrl.activeSourceId = target.id;
      return { source_id: target.id, display: target.name, width: target.width, height: target.height };
    },
    async setQuality(opts) {
      ctrl.setQualityCalls.push(opts);
      if (ctrl.setQualityError) {
        const err = ctrl.setQualityError;
        ctrl.setQualityError = null;
        throw err;
      }
      if (opts.quality !== undefined) ctrl.activeQuality = opts.quality;
      if (opts.audio !== undefined) ctrl.activeAudio = opts.audio;
      return { quality: ctrl.activeQuality, audio: ctrl.activeAudio };
    },
  });
  return {
    desktop,
    isConnected: () => true,
    isChecking: () => false,
    connectionPhase: () => "connected",
    onEvent: () => () => {},
  } as unknown as LiveSession;
}

function seedHost(ctrl: ReconfigureCtrl) {
  const host: PairResult = {
    deviceId: "dev_rec1234",
    psk: new Uint8Array(32),
    daemonPk: new Uint8Array(32),
    daemonId: "d_rec1234567890123",
    fp: "2".repeat(16),
    relayOrigin: "https://pairfob.com",
    label: "Browser",
    createdAt: 1_700_000_000_000,
    hostname: "Mac Studio",
    lastSeen: 1_700_000_000_000,
  };
  setComputers([host]);
  setCredential(host);
  setPhase("live");
  setNetworkMode("auto");
  setSessionTransport("p2p");
  applyCapabilities({
    ...NO_OPERATION_CAPABILITIES,
    view_desktop: true,
    control_desktop: true,
    listen_desktop_audio: true,
  }, []);
  attachLiveSession(createFakeSession(ctrl));
}

function twoSources(switchable = true): DesktopSourcesResult {
  const sources: DesktopSource[] = [
    { id: "disp-1", name: "Built-in Retina", width: 3456, height: 2234, primary: true, active: true },
    { id: "disp-2", name: "Studio Display", width: 5120, height: 2880, primary: false, active: false },
  ];
  return { sources, switchable };
}

beforeEach(async () => {
  await resetBoardTestDOM();
  savedMatchMedia = window.matchMedia.bind(window);
  savedScreenDesc = Object.getOwnPropertyDescriptor(globalThis, "screen");
  pointerState = { fine: true, coarse: false };
  happy.happyDOM.setWindowSize({ width: 1440, height: 900 });
  installPointerMatchMedia();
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
  if (savedScreenDesc) Object.defineProperty(globalThis, "screen", savedScreenDesc);
  else delete (globalThis as unknown as Record<string, unknown>).screen;
  setDesktopLive(false);
  attachLiveSession(null);
  setComputers([]);
  setCredential(null);
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES }, []);
  localStorage.removeItem(DESKTOP_PREFS_KEY);
});

test("multi-display switcher hot-switches displays, handles inline errors without disconnect, and shows single-display hint when locked", async () => {
  const ctrl: ReconfigureCtrl = {
    openCalls: [],
    closeCalls: 0,
    inputEvents: [],
    sourcesResult: twoSources(true),
    selectSourceCalls: [],
    selectSourceError: null,
    setQualityCalls: [],
    setQualityError: null,
    activeSourceId: "disp-1",
    activeQuality: "balanced",
    activeAudio: false,
  };
  seedHost(ctrl);

  await act(async () => {
    renderReact(<DesktopScreen />);
    await new Promise(done => setTimeout(done, 25));
  });
  expect(getDesktopLive()).toBeTrue();
  expect(ctrl.openCalls).toHaveLength(1);

  const qualityBtn = appRoot().querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.qualityAudio")}"]`)!;
  await act(async () => {
    qualityBtn.click();
    await new Promise(done => setTimeout(done, 20));
  });

  // Both displays appear with resolution and primary badge
  const opts = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-display-opt")];
  expect(opts).toHaveLength(2);
  expect(opts[0].textContent).toContain("Built-in Retina");
  expect(opts[0].textContent).toContain(t("desktop.displayPrimary"));
  expect(opts[0].textContent).toContain("3456×2234");
  expect(opts[0].getAttribute("aria-pressed")).toBe("true");
  expect(opts[1].textContent).toContain("Studio Display");
  expect(opts[1].textContent).toContain("5120×2880");

  // Click Studio Display -> switches in-place with ZERO close/open reconnects
  await act(async () => {
    opts[1].click();
    await new Promise(done => setTimeout(done, 20));
  });
  expect(ctrl.selectSourceCalls).toEqual(["disp-2"]);
  expect(ctrl.openCalls).toHaveLength(1);
  expect(ctrl.closeCalls).toBe(0);
  expect(appRoot().querySelector(".rd-host-chip-name")?.textContent).toContain("Studio Display");
  expect(appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-display-opt")[1].getAttribute("aria-pressed")).toBe("true");

  // Non-fatal error shows inline alert without killing the live stream
  ctrl.selectSourceError = new ProtocolError("conflict", "busy");
  await act(async () => {
    appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-display-opt")[0].click();
    await new Promise(done => setTimeout(done, 20));
  });
  expect(getDesktopLive()).toBeTrue();
  expect(appRoot().querySelector(".rd-pop-error")?.textContent).toBe(t("desktop.displaySwitchError"));

  // Non-switchable single-display policy renders static active display + setup hint
  ctrl.sourcesResult = twoSources(false);
  await act(async () => {
    qualityBtn.click();
    await Promise.resolve();
  });
  await act(async () => {
    qualityBtn.click();
    await new Promise(done => setTimeout(done, 20));
  });
  expect(appRoot().querySelectorAll(".rd-pop-display-opt")).toHaveLength(0);
  expect(appRoot().textContent).toContain(t("desktop.displayNote"));
});

test("hot quality and audio switching avoid reconnect, while unnegotiated audio falls back cleanly to reopen", async () => {
  const ctrl: ReconfigureCtrl = {
    openCalls: [],
    closeCalls: 0,
    inputEvents: [],
    sourcesResult: twoSources(true),
    selectSourceCalls: [],
    selectSourceError: null,
    setQualityCalls: [],
    setQualityError: null,
    activeSourceId: "disp-1",
    activeQuality: "balanced",
    activeAudio: false,
  };
  seedHost(ctrl);

  await act(async () => {
    renderReact(<DesktopScreen />);
    await new Promise(done => setTimeout(done, 25));
  });
  expect(ctrl.openCalls).toEqual([{ control: true, audio: false, quality: "balanced" }]);

  // Open Quality popover and switch to "detail" -> hot setQuality with ZERO close/open
  const qualityBtn = appRoot().querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.qualityAudio")}"]`)!;
  await act(async () => {
    qualityBtn.click();
    await new Promise(done => setTimeout(done, 15));
  });
  const detailBtn = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-option")].find(
    b => b.textContent?.includes(t("desktop.detail")),
  )!;
  await act(async () => {
    detailBtn.click();
    await new Promise(done => setTimeout(done, 15));
  });
  expect(ctrl.setQualityCalls).toEqual([{ quality: "detail" }]);
  expect(ctrl.openCalls).toHaveLength(1);
  expect(ctrl.closeCalls).toBe(0);
  expect(detailBtn.getAttribute("aria-pressed")).toBe("true");

  // Enabling audio when PeerConnection opened with audio=false hits conflict -> seamlessly reopens with audio=true
  const audioBtn = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-chip")].find(
    b => b.textContent === t("desktop.audioOff"),
  )!;
  await act(async () => {
    audioBtn.click();
    await new Promise(done => setTimeout(done, 30));
  });
  expect(ctrl.openCalls).toHaveLength(2);
  expect(ctrl.openCalls[1]).toEqual({ control: true, audio: true, quality: "detail" });
  expect(ctrl.closeCalls).toBe(1);

  // Now that audio IS negotiated, toggling audio off and back on works hot with ZERO reconnect!
  if (!appRoot().querySelector(`.rd-popover[aria-label="${t("desktop.qualityAudio")}"]`)) {
    await act(async () => {
      qualityBtn.click();
      await new Promise(done => setTimeout(done, 15));
    });
  }
  const audioOnBtn = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-chip")].find(
    b => b.textContent === t("desktop.audioOn"),
  )!;
  await act(async () => {
    audioOnBtn.click();
    await new Promise(done => setTimeout(done, 15));
  });
  expect(ctrl.openCalls).toHaveLength(2);
  expect(ctrl.closeCalls).toBe(1);
  expect(ctrl.setQualityCalls.at(-1)).toEqual({ audio: false });

  const audioOffBtn = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-pop-chip")].find(
    b => b.textContent === t("desktop.audioOff"),
  )!;
  await act(async () => {
    audioOffBtn.click();
    await new Promise(done => setTimeout(done, 15));
  });
  expect(ctrl.openCalls).toHaveLength(2);
  expect(ctrl.closeCalls).toBe(1);
  expect(ctrl.setQualityCalls.at(-1)).toEqual({ audio: true });
});

test("phone landscape HUD includes quick Mute/Unmute button when audio is active and Files shortcut releases inputs", async () => {
  pointerState = { fine: false, coarse: true };
  Object.defineProperty(globalThis, "screen", { configurable: true, value: { width: 844, height: 390 } });
  happy.happyDOM.setWindowSize({ width: 844, height: 390 });
  setDefaultAudio(true);

  const ctrl: ReconfigureCtrl = {
    openCalls: [],
    closeCalls: 0,
    inputEvents: [],
    sourcesResult: twoSources(true),
    selectSourceCalls: [],
    selectSourceError: null,
    setQualityCalls: [],
    setQualityError: null,
    activeSourceId: "disp-1",
    activeQuality: "balanced",
    activeAudio: true,
  };
  seedHost(ctrl);

  let filesOpens = 0;
  await act(async () => {
    renderReact(<DesktopScreen onBack={() => {}} onOpenFiles={() => { filesOpens += 1; }} />);
    await new Promise(done => setTimeout(done, 25));
  });

  const hud = appRoot().querySelector(".rd-floating-hud")!;
  expect(hud).not.toBeNull();
  const muteBtn = hud.querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.mute")}"]`)!;
  expect(muteBtn).not.toBeNull();
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  const video = appRoot().querySelector<HTMLVideoElement>("video.rd-video")!;
  expect(video.muted).toBeFalse();

  act(() => { muteBtn.click(); });
  expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
  expect(video.muted).toBeTrue();

  const filesBtn = hud.querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.files")}"]`)!;
  expect(filesBtn).not.toBeNull();
  act(() => { filesBtn.click(); });
  expect(filesOpens).toBe(1);
  expect(ctrl.inputEvents.some(e => e.kind === "release")).toBeTrue();
});
