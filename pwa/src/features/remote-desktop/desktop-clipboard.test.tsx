import { happy, resetBoardTestDOM } from "../../../test-support/dom";
import { expectDifferentNode } from "../../../test-support/node-identity";
import { renderReact, unmountReact } from "../../../test-support/react-harness";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { appRoot } from "../../app/dom-root";
import { setLang, t } from "../../lib/i18n";
import { NO_OPERATION_CAPABILITIES } from "../../lib/operations";
import type { PairResult } from "../../lib/protocol/client";
import { ProtocolError } from "../../lib/protocol/errors";
import type { DesktopEvent, DesktopRPC } from "../../lib/protocol/remote-desktop";
import type { LiveSession } from "../../lib/protocol/session-types";
import { attachLiveSession, setComputers, setCredential } from "../computers/catalog-store";
import { setNetworkMode, setPhase, setSessionTransport } from "../connection/connection-store";
import { applyCapabilities } from "../operations/capabilities-store";
import { DesktopClipboardPopover } from "./desktop-clipboard-popover";
import { DESKTOP_PREFS_KEY, setDefaultAudio, setDefaultMode, setDefaultQuality, setTouchMode } from "./desktop-prefs";
import { setDesktopLive } from "./desktop-status";
import { DesktopScreen } from "./desktop-surface";

type ClipboardCtrl = {
  macText: string;
  writtenToMac: string[];
  inputEvents: DesktopEvent[];
  readError?: Error;
  writeError?: Error;
};

let savedRTC: unknown;
let savedMS: unknown;
let savedPlay: unknown;
let savedRVC: unknown;
let savedCancelRVC: unknown;
let savedMatchMedia: typeof window.matchMedia;
let savedClipboardDesc: PropertyDescriptor | undefined;
let savedScreenDesc: PropertyDescriptor | undefined;
let pointerState = { fine: true, coarse: false };

function installFakeWebRTC(): void {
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
    this.dispatchEvent(new happy.Event("playing"));
  };
  proto.requestVideoFrameCallback = () => 1;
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

function seedHost(ctrl: ClipboardCtrl, canControl = true): void {
  const host: PairResult = {
    deviceId: "dev_clip1234",
    psk: new Uint8Array(32),
    daemonPk: new Uint8Array(32),
    daemonId: "d_clip123456789012",
    fp: "2".repeat(16),
    relayOrigin: "https://pairfob.com",
    label: "Browser",
    createdAt: 1_700_000_000_000,
    hostname: "MacBook Pro",
    lastSeen: 1_700_000_000_000,
  };
  const desktop = (): DesktopRPC => ({
    async open() { return { sdp: "v=0\r\n", display: "Retina 16\"" }; },
    async ping() { return { rtp_time: 101, healthy: true }; },
    async input(event) { ctrl.inputEvents.push(event); },
    async close() {},
    async clipboardRead() {
      if (ctrl.readError) throw ctrl.readError;
      return ctrl.macText;
    },
    async clipboardWrite(text) {
      if (ctrl.writeError) throw ctrl.writeError;
      ctrl.writtenToMac.push(text);
    },
  });
  setComputers([host]);
  setCredential(host);
  setPhase("live");
  setNetworkMode("auto");
  setSessionTransport("p2p");
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES, view_desktop: true, control_desktop: canControl }, []);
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
  savedClipboardDesc = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  savedScreenDesc = Object.getOwnPropertyDescriptor(globalThis, "screen");
  pointerState = { fine: true, coarse: false };
  happy.happyDOM.setWindowSize({ width: 1440, height: 900 });
  installPointerMatchMedia();
  installFakeWebRTC();
  setLang("en");
  localStorage.removeItem(DESKTOP_PREFS_KEY);
  setDefaultMode("control");
  setDefaultQuality("balanced");
  setDefaultAudio(false);
  setTouchMode("trackpad");
  setDesktopLive(false);
});

afterEach(() => {
  act(() => unmountReact());
  uninstallFakeWebRTC();
  window.matchMedia = savedMatchMedia;
  globalThis.matchMedia = savedMatchMedia;
  if (savedClipboardDesc) Object.defineProperty(navigator, "clipboard", savedClipboardDesc);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  if (savedScreenDesc) Object.defineProperty(globalThis, "screen", savedScreenDesc);
  else delete (globalThis as unknown as Record<string, unknown>).screen;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  setDesktopLive(false);
  attachLiveSession(null);
  setComputers([]);
  setCredential(null);
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES }, []);
  localStorage.removeItem(DESKTOP_PREFS_KEY);
});

test("desktop mouse clipboard sync copies from Mac, pastes to Mac in control mode, and hides clipboard in view mode", async () => {
  let localClipboard = "local text";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => { localClipboard = text; },
      readText: async () => localClipboard,
    },
  });
  const ctrl: ClipboardCtrl = { macText: "mac text", writtenToMac: [], inputEvents: [] };
  seedHost(ctrl, true);

  await act(async () => {
    renderReact(<DesktopScreen onBack={() => {}} />);
    await new Promise(done => setTimeout(done, 25));
  });

  const clipBtn = appRoot().querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.clipboard")}"]`)!;
  expect(clipBtn).not.toBeNull();
  act(() => { clipBtn.click(); });

  const fromMac = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-clip-btn")].find(b => b.textContent?.includes(t("desktop.clipFromMac")))!;
  const toMac = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-clip-btn")].find(b => b.textContent?.includes(t("desktop.clipToMac")))!;
  expect(fromMac).toBeTruthy();
  expect(toMac).toBeTruthy();

  await act(async () => { fromMac.click(); await Promise.resolve(); });
  expect(localClipboard).toBe("mac text");
  expect(appRoot().querySelector(".rd-clip-status")?.textContent).toBe(t("desktop.clipCopiedFromMac"));

  localClipboard = "pasted from laptop";
  await act(async () => { toMac.click(); await Promise.resolve(); });
  expect(ctrl.writtenToMac).toEqual(["pasted from laptop"]);
  expect(appRoot().querySelector(".rd-clip-status")?.textContent).toBe(t("desktop.clipSentToMac"));

  // Switch to View mode -> clipboard button disappears and DesktopClipboardPopover blocks both read & write.
  const viewOption = [...appRoot().querySelectorAll<HTMLButtonElement>('.rd-mode-seg [role="radio"]')].find(
    b => b.textContent === t("desktop.modeViewShort"),
  )!;
  await act(async () => { viewOption.click(); await Promise.resolve(); });
  expect(appRoot().querySelector(`button[aria-label="${t("desktop.clipboard")}"]`)).toBeNull();

  act(() => { unmountReact(); });
  let viewReadCalls = 0;
  act(() => {
    renderReact(
      <DesktopClipboardPopover
        controlActive={false}
        onClose={() => {}}
        onReadClipboard={async () => { viewReadCalls++; return "nope"; }}
        onWriteClipboard={async () => {}}
      />,
    );
  });
  expect(appRoot().textContent).not.toContain(t("desktop.clipFromMac"));
  expect(appRoot().textContent).not.toContain(t("desktop.clipToMac"));
  expect(appRoot().textContent).toContain(t("desktop.clipForbidden"));
  expect(viewReadCalls).toBe(0);
});

test("phone touch clipboard handles denied Clipboard API fallbacks without auto-focus and stays live on unknown_op", async () => {
  pointerState = { fine: false, coarse: true };
  happy.happyDOM.setWindowSize({ width: 390, height: 844 });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => { throw new Error("NotAllowedError"); },
      readText: async () => { throw new Error("NotAllowedError"); },
    },
  });
  const ctrl: ClipboardCtrl = { macText: "secret from mac", writtenToMac: [], inputEvents: [] };
  seedHost(ctrl, true);

  await act(async () => {
    renderReact(<DesktopScreen onBack={() => {}} />);
    await new Promise(done => setTimeout(done, 25));
  });

  act(() => { appRoot().querySelector<HTMLButtonElement>(`button[aria-label="${t("desktop.clipboard")}"]`)!.click(); });
  const toMac = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-clip-btn")].find(b => b.textContent?.includes(t("desktop.clipToMac")))!;
  await act(async () => { toMac.click(); await Promise.resolve(); });

  const box = appRoot().querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("desktop.clipToMac")}"]`)!;
  expect(box).not.toBeNull();
  expectDifferentNode(document.activeElement, box);
  expect(appRoot().querySelector(".rd-clip-status")?.textContent).toBe(t("desktop.clipPasteFallbackHint"));

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!;
    setter.call(box, "manual paste");
    box.dispatchEvent(new happy.Event("input", { bubbles: true }) as unknown as Event);
  });
  const sendBtn = appRoot().querySelector<HTMLButtonElement>(".rd-clip-fallback-actions button")!;
  expect(sendBtn.disabled).toBe(false);
  await act(async () => { sendBtn.click(); await Bun.sleep(0); });
  expect(ctrl.writtenToMac).toEqual(["manual paste"]);

  // Write denied fallback shows selectable text
  const fromMac = [...appRoot().querySelectorAll<HTMLButtonElement>(".rd-clip-btn")].find(b => b.textContent?.includes(t("desktop.clipFromMac")))!;
  await act(async () => { fromMac.click(); await Bun.sleep(0); });
  expect(appRoot().querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("desktop.clipFromMac")}"]`)?.value).toBe("secret from mac");

  // Older daemon unknown_op / unsupported shows inline guidance without closing stream
  ctrl.readError = new ProtocolError("unknown_op", "unknown op DesktopClipboardRead");
  await act(async () => { fromMac.click(); await Bun.sleep(0); });
  expect(appRoot().querySelector(".rd-clip-status")?.textContent).toBe(t("desktop.clipUnsupported"));
  expect(appRoot().querySelector(".rd-state-card")).toBeNull();
});

test("tablet touch and phone landscape HUD reach clipboard popover, and hidden visibility sends release", async () => {
  pointerState = { fine: false, coarse: true };
  happy.happyDOM.setWindowSize({ width: 1024, height: 768 });
  const ctrl: ClipboardCtrl = { macText: "", writtenToMac: [], inputEvents: [] };
  seedHost(ctrl, true);

  await act(async () => {
    renderReact(<DesktopScreen onBack={() => {}} onToggleRail={() => {}} />);
    await new Promise(done => setTimeout(done, 25));
  });
  expect(appRoot().querySelector(`button[aria-label="${t("desktop.clipboard")}"]`)).not.toBeNull();

  // Switch to phone landscape -> topbar hides, HUD exposes clipboard button
  Object.defineProperty(globalThis, "screen", { configurable: true, value: { width: 844, height: 390 } });
  await act(async () => {
    happy.happyDOM.setWindowSize({ width: 844, height: 390 });
    await Promise.resolve();
  });
  const hudClipBtn = appRoot().querySelector<HTMLButtonElement>(`.rd-floating-hud button[aria-label="${t("desktop.clipboard")}"]`)!;
  expect(hudClipBtn).not.toBeNull();
  act(() => { hudClipBtn.click(); });
  expect(appRoot().querySelector(`.rd-popover[aria-label="${t("desktop.clipboard")}"]`)).not.toBeNull();

  // Visibility hidden sends release before closing
  await act(async () => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new happy.Event("visibilitychange") as unknown as Event);
    await Promise.resolve();
  });
  expect(ctrl.inputEvents.some(e => e.kind === "release")).toBe(true);
});
