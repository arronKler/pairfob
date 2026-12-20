import { afterEach, beforeEach, expect, test } from "bun:test";
import { happy, resetBoardTestDOM } from "../../../test-support/dom";
import { ProtocolError } from "../../lib/protocol/errors";
import { DEFAULT_DIRECT_ICE_SERVERS, setOriginIceServers } from "../../lib/protocol/ice-servers";
import type { DesktopEvent, DesktopRPC } from "../../lib/protocol/remote-desktop";
import { DesktopConnection } from "./connection";

class MediaPeer extends EventTarget {
  static lastConfig: RTCConfiguration | undefined;
  connectionState: RTCPeerConnectionState = "connected";
  iceGatheringState = "complete";
  signalingState: RTCSignalingState = "stable";
  localDescription = { type: "offer", sdp: "v=0\r\na=candidate:1 1 udp 100 127.0.0.1 9999 typ host\r\n" };
  remoteAnswers: RTCSessionDescriptionInit[] = [];
  offerOptions: Array<RTCOfferOptions | undefined> = [];
  localDescriptions: Array<RTCSessionDescriptionInit | undefined> = [];
  onconnectionstatechange?: () => void;
  ontrack?: (event: { track: { onended?: () => void } }) => void;
  constructor(config?: RTCConfiguration) {
    super();
    MediaPeer.lastConfig = config;
    peer = this;
  }
  addTransceiver() {}
  async createOffer(options?: RTCOfferOptions) {
    this.offerOptions.push(options);
    if (options?.iceRestart) {
      this.localDescription = { type: "offer", sdp: "v=0\r\na=ice-ufrag:restarted\r\na=candidate:2 1 udp 100 127.0.0.1 9998 typ host\r\n" };
    }
    return this.localDescription;
  }
  async setLocalDescription(desc?: RTCSessionDescriptionInit) {
    this.localDescriptions.push(desc);
    if (desc?.type === "offer") this.signalingState = "have-local-offer";
    if (desc?.type === "rollback") this.signalingState = "stable";
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteAnswers.push(desc);
    this.signalingState = "stable";
  }
  async getStats() { return new Map(); }
  change(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  close() { this.change("closed"); }
}

let peer: MediaPeer;
let connection: DesktopConnection;
let video: HTMLVideoElement;
let frameCallback: VideoFrameRequestCallback;
const originalPeer = globalThis.RTCPeerConnection;
const originalStream = globalThis.MediaStream;
const down: DesktopEvent = { kind: "down", x: .5, y: .5, button: "left" };

beforeEach(async () => {
  await resetBoardTestDOM();
  Object.assign(globalThis, { RTCPeerConnection: MediaPeer, MediaStream: happy.MediaStream });
  video = document.createElement("video");
  Object.defineProperties(video, { videoWidth: { value: 640 }, readyState: { value: 4 } });
  video.play = async () => {};
  video.requestVideoFrameCallback = callback => { frameCallback = callback; return 1; };
  video.cancelVideoFrameCallback = () => {};
});

afterEach(() => {
  connection?.close();
  setOriginIceServers(undefined);
  Object.assign(globalThis, { RTCPeerConnection: originalPeer, MediaStream: originalStream });
});

function present(stamp: number, submitted = performance.now()) {
  frameCallback(performance.now(), {
    presentationTime: submitted, expectedDisplayTime: submitted, rtpTimestamp: stamp,
  } as VideoFrameCallbackMetadata);
}

async function open(overrides: Partial<DesktopRPC> = {}) {
  const sent: DesktopEvent[] = [];
  const failures: Array<{ message: string; code?: string }> = [];
  connection = new DesktopConnection({
    open: async () => ({ display: "display", sdp: "answer" }),
    close: async () => {},
    input: async e => { sent.push(e); },
    ping: async () => {},
    ...overrides,
  }, video, (message, code) => { failures.push({ message, code }); });
  await connection.start(true, false, "balanced", () => {});
  present(101);
  return { sent, failures };
}

function endTrack() {
  const track: { onended?: () => void } = {};
  Object.defineProperty(video.srcObject!, "addTrack", { value: () => {} });
  peer.ontrack?.({ track });
  track.onended?.();
}

test("a disconnected media peer admits only the internal release until the recovered picture is fresh", async () => {
  const { sent } = await open();
  expect(connection.send(down)).toBe(true);
  const stale = performance.now();
  peer.change("disconnected");
  present(102);
  expect(connection.hasHealthyPlayback()).toBe(false);
  expect(connection.send(down)).toBe(false);
  expect(connection.send({ kind: "release" })).toBe(false);
  peer.change("connected");
  present(103, stale);
  expect(connection.send(down)).toBe(false);
  present(104);
  expect(connection.send(down)).toBe(true);
  expect(sent.map(event => event.kind)).toEqual(["down", "release", "down"]);
});

test("an acknowledgement cannot dispatch queued clicks after an unannounced media outage", async () => {
  const sent: string[] = [];
  const ack = Promise.withResolvers<void>();
  await open({ input: async event => { sent.push(event.kind); await ack.promise; } });
  for (let i = 0; i < 7; i++) expect(connection.send(down)).toBe(true);
  expect(sent).toHaveLength(4);
  peer.connectionState = "disconnected";
  ack.resolve();
  await Bun.sleep(0);
  expect(sent).toEqual(["down", "down", "down", "down", "release"]);
});

test("host-side media backpressure drops pending input, releases buttons, and waits for fresh evidence", async () => {
  const sent: string[] = [];
  const rejection = Promise.withResolvers<void>();
  await open({ input: async event => { sent.push(event.kind); if (event.kind !== "release") await rejection.promise; } });
  for (let i = 0; i < 7; i++) connection.send(down);
  rejection.reject(new ProtocolError("backpressure"));
  await Bun.sleep(0);
  expect(connection.send(down)).toBe(false);
  expect(sent).toEqual(["down", "down", "down", "down", "release"]);
  present(103);
  expect(connection.hasHealthyPlayback()).toBe(true);
});

for (const hostReason of [
  new ProtocolError("kicked", "desktop session taken over by another window"),
  new ProtocolError("forbidden", "[reason:stopped_on_host] desktop session is closed"),
]) {
  test(`an ended track preserves ${hostReason.code} even when the host archives the reason during Close`, async () => {
    const closed = Promise.withResolvers<void>();
    const calls: string[] = [];
    let archived = false;
    const { failures } = await open({
      ping: async () => {
        calls.push("ping");
        if (archived) throw hostReason;
      },
      close: async () => { calls.push("close"); await closed.promise; archived = true; },
    });
    endTrack();
    peer.change("failed");
    await Bun.sleep(0);
    expect(connection.confirmingEnd).toBe(true);
    expect(connection.send(down)).toBe(false);
    expect(calls).toEqual(["ping", "close"]);
    closed.resolve();
    await Bun.sleep(0);
    expect(calls).toEqual(["ping", "close", "ping"]);
    expect(failures).toEqual([{ message: hostReason.message, code: hostReason.code }]);
  });
}

test("an unconfirmed host outcome requires a user action", async () => {
  const { failures } = await open({
    ping: async () => { throw new ProtocolError("disconnected"); },
    close: async () => { throw new ProtocolError("timeout"); },
  });
  endTrack();
  await Bun.sleep(0);
  expect(failures[0]?.code).toBe("unconfirmed_end");
});

test("an old daemon's generic closed reply cannot stand in for a normal close receipt", async () => {
  let closed = false;
  const { failures } = await open({
    ping: async () => { if (closed) throw new ProtocolError("forbidden", "desktop session is closed"); },
    close: async () => { closed = true; },
  });
  endTrack();
  await Bun.sleep(0);
  expect(failures[0]?.code).toBe("forbidden");
});

test("confirmed teardown cannot resolve an unknown input outcome or replay the event", async () => {
  let closed = false;
  const events: string[] = [];
  const { failures } = await open({
    input: async event => {
      events.push(event.kind);
      if (event.kind === "down") throw new ProtocolError("unknown_outcome", "desktop input interrupted");
    },
    ping: async () => { if (closed) throw new ProtocolError("forbidden", "desktop session closed normally"); },
    close: async () => { closed = true; },
  });
  connection.send(down);
  await Bun.sleep(0);
  expect(failures[0]?.code).toBe("unknown_outcome");
  expect(events).toEqual(["down", "release"]);
});

test("a provisional heartbeat end becomes retryable after a positive normal-close receipt", async () => {
  let closed = false;
  const { failures } = await open({
    ping: async () => {
      if (closed) throw new ProtocolError("forbidden", "desktop session closed normally");
      throw new ProtocolError("unknown_outcome", "desktop session end is unconfirmed");
    },
    close: async () => { closed = true; },
  });
  const until = performance.now() + 6000;
  while (!failures.length && performance.now() < until) await Bun.sleep(20);
  expect(failures[0]?.code).toBe("disconnected");
});

test("uses shared directIceServers() on RTCPeerConnection", async () => {
  await open();
  expect(MediaPeer.lastConfig?.iceServers).toEqual(DEFAULT_DIRECT_ICE_SERVERS.map(s => ({ ...s })));
  connection.close();

  setOriginIceServers([{ urls: "stun:stun.example.net:3478" }]);
  await open();
  expect(MediaPeer.lastConfig?.iceServers).toEqual([{ urls: "stun:stun.example.net:3478" }]);
});

test("transient disconnected peer attempts bounded ICE restart inside the grace window and recovers without teardown", async () => {
  const restarts: string[] = [];
  let closed = 0;
  const { failures, sent } = await open({
    restart: async sdp => {
      restarts.push(sdp);
      return { sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" };
    },
    close: async () => { closed++; },
  });

  peer.change("disconnected");
  await Bun.sleep(10);
  expect(peer.offerOptions.some(o => o?.iceRestart === true)).toBe(true);
  expect(restarts).toHaveLength(1);
  expect(restarts[0]).toContain("a=ice-ufrag:restarted");
  expect(peer.remoteAnswers.at(-1)?.sdp).toBe("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n");
  expect(failures).toEqual([]);
  expect(closed).toBe(0);

  peer.change("connected");
  present(201);
  expect(connection.send(down)).toBe(true);
  expect(sent.map(e => e.kind)).toEqual(["release", "down"]);
});

for (const errCode of ["unknown_op", "unsupported"] as const) {
  test(`ICE restart falls back cleanly to teardown when daemon returns ${errCode}`, async () => {
    let restartCalls = 0;
    let closed = false;
    const { failures } = await open({
      restart: async () => {
        restartCalls++;
        throw new ProtocolError(errCode, "not implemented");
      },
      ping: async () => {
        if (closed) throw new ProtocolError("forbidden", "desktop session closed normally");
      },
      close: async () => { closed = true; },
    });
    peer.change("disconnected");
    await Bun.sleep(10);
    expect(restartCalls).toBe(1);
    expect(peer.localDescriptions.at(-1)?.type).toBe("rollback");
    expect(failures).toEqual([]);

    // Recovers once, then disconnects again -> does not spam unsupported DesktopRestart.
    peer.change("connected");
    peer.change("disconnected");
    await Bun.sleep(10);
    expect(restartCalls).toBe(1);

    const until = performance.now() + 4500;
    while (!failures.length && performance.now() < until) await Bun.sleep(25);
    expect(failures[0]?.code).toBe("disconnected");
    connection.close();
  });
}

test("clipboard helpers delegate to RPC and enforce control mode for reads and writes", async () => {
  await open({
    clipboardRead: async () => "from-mac",
    clipboardWrite: async () => {},
  });
  expect(await connection.readClipboard()).toBe("from-mac");
  await expect(connection.writeClipboard("to-mac")).resolves.toBeUndefined();
  connection.close();

  // View-only connection rejects both clipboardRead and clipboardWrite with forbidden.
  connection = new DesktopConnection({
    open: async () => ({ display: "display", sdp: "answer" }),
    close: async () => {},
    input: async () => {},
    ping: async () => {},
    clipboardRead: async () => "view-read",
    clipboardWrite: async () => {},
  }, video, () => {});
  await connection.start(false, false, "balanced", () => {});
  await expect(connection.readClipboard()).rejects.toThrow("forbidden");
  await expect(connection.writeClipboard("blocked")).rejects.toThrow("forbidden");
});

test("a recovered network completes the restart offer already received by the Mac", async () => {
  const answer = Promise.withResolvers<{ sdp: string }>();
  const received = Promise.withResolvers<void>();
  const { failures } = await open({ restart: () => { received.resolve(); return answer.promise; } });
  peer.change("disconnected");
  await received.promise;
  peer.change("connected");
  expect(connection.send(down)).toBe(false);
  answer.resolve({ sdp: "answer-after-recovery" });
  await Bun.sleep(0);
  expect(peer.remoteAnswers.at(-1)?.sdp).toBe("answer-after-recovery");
  expect(peer.signalingState).toBe("stable");
  present(205);
  expect(connection.send(down)).toBe(true);
  expect(failures).toEqual([]);
});

test("listSources, selectSource, and setQuality handle hot switching, input release, and negotiated audio checks", async () => {
  const qualityCalls: Array<{ quality?: string; audio?: boolean }> = [];
  const selectedIds: string[] = [];
  const { sent } = await open({
    sources: async () => ({
      switchable: true,
      sources: [
        { id: "d1", name: "Built-in", width: 3456, height: 2234, primary: true, active: true },
        { id: "d2", name: "Studio", width: 5120, height: 2880, primary: false, active: false },
      ],
    }),
    selectSource: async sourceId => {
      selectedIds.push(sourceId);
      return { source_id: sourceId, display: "Studio", width: 5120, height: 2880 };
    },
    setQuality: async opts => {
      qualityCalls.push(opts);
      return { quality: opts.quality ?? "balanced", audio: opts.audio ?? false };
    },
  });

  const listed = await connection.listSources();
  expect(listed?.switchable).toBe(true);
  expect(listed?.sources).toHaveLength(2);

  // selectSource releases held input in control mode and returns new display info.
  const switched = await connection.selectSource("d2");
  expect(switched).toEqual({ source_id: "d2", display: "Studio", width: 5120, height: 2880 });
  expect(selectedIds).toEqual(["d2"]);
  expect(sent.map(e => e.kind)).toEqual(["release"]);

  // Hot quality switch succeeds without reopening.
  expect(await connection.setQuality({ quality: "detail" })).toEqual({ quality: "detail", audio: false });
  expect(qualityCalls).toEqual([{ quality: "detail" }]);

  // Enabling audio when PeerConnection opened with audio=false fails with conflict before hitting RPC.
  await expect(connection.setQuality({ audio: true })).rejects.toMatchObject({ code: "conflict" });
  expect(qualityCalls).toHaveLength(1);
  connection.close();

  // When opened WITH audio=true, toggling audio off and back on works hot.
  const audioCalls: Array<{ quality?: string; audio?: boolean }> = [];
  const viewSent: DesktopEvent[] = [];
  connection = new DesktopConnection({
    open: async () => ({ display: "display", sdp: "answer" }),
    close: async () => {},
    input: async e => { viewSent.push(e); },
    ping: async () => {},
    selectSource: async sourceId => ({ source_id: sourceId, display: "Studio", width: 5120, height: 2880 }),
    setQuality: async opts => {
      audioCalls.push(opts);
      return { quality: opts.quality ?? "balanced", audio: opts.audio ?? true };
    },
  }, video, () => {});
  await connection.start(false, true, "balanced", () => {});
  // View-only selectSource does NOT send DesktopInput release.
  await connection.selectSource("d2");
  expect(viewSent).toEqual([]);
  expect(await connection.setQuality({ audio: false })).toEqual({ quality: "balanced", audio: false });
  expect(await connection.setQuality({ audio: true })).toEqual({ quality: "balanced", audio: true });
  expect(audioCalls).toEqual([{ audio: false }, { audio: true }]);
});

test("older daemon unknown_op/unsupported makes listSources return null and caches reconfigureUnsupported", async () => {
  let setQualityCalls = 0;
  await open({
    sources: async () => { throw new ProtocolError("unknown_op", "unknown op"); },
    setQuality: async () => {
      setQualityCalls++;
      throw new ProtocolError("unknown_op", "unknown op");
    },
  });
  expect(await connection.listSources()).toBeNull();
  await expect(connection.setQuality({ quality: "motion" })).rejects.toMatchObject({ code: "unknown_op" });
  await expect(connection.setQuality({ quality: "detail" })).rejects.toMatchObject({ code: "unsupported" });
  expect(setQualityCalls).toBe(1);
});

test("video-only autoplay NotAllowedError falls back to muted playback without failing the stream", async () => {
  let playCalls = 0;
  video.play = async () => {
    playCalls++;
    if (playCalls === 1) throw new DOMException("autoplay blocked", "NotAllowedError");
  };
  const failures: Array<{ message: string; code?: string }> = [];
  connection = new DesktopConnection({
    open: async () => ({ display: "display", sdp: "answer" }),
    close: async () => {},
    input: async () => {},
    ping: async () => {},
  }, video, (message, code) => { failures.push({ message, code }); });
  await expect(connection.start(true, false, "balanced", () => {})).resolves.toBeUndefined();
  expect(playCalls).toBe(2);
  expect(video.muted).toBe(true);
  expect(failures).toEqual([]);

  // Even if muted retry is also blocked by browser policy, video-only stream stays alive.
  connection.close();
  video.muted = false;
  video.play = async () => { throw new DOMException("still blocked", "NotAllowedError"); };
  connection = new DesktopConnection({
    open: async () => ({ display: "display", sdp: "answer" }),
    close: async () => {},
    input: async () => {},
    ping: async () => {},
  }, video, (message, code) => { failures.push({ message, code }); });
  await expect(connection.start(true, false, "balanced", () => {})).resolves.toBeUndefined();
  expect(failures).toEqual([]);
});

test("disconnect grace waits for an in-flight DesktopRestart past 3.5s", async () => {
  const answer = Promise.withResolvers<{ sdp: string }>();
  const { failures } = await open({ restart: () => answer.promise });
  peer.change("disconnected");
  await Bun.sleep(3650);
  expect(failures).toEqual([]);
  answer.resolve({ sdp: "slow-restart-answer" });
  await Bun.sleep(0);
  peer.change("connected");
  present(210);
  expect(connection.send(down)).toBe(true);
  expect(failures).toEqual([]);
});

test("discrete input burst overflow releases and pauses input without closing the connection", async () => {
  const acks: Array<() => void> = [];
  const sent: DesktopEvent[] = [];
  const { failures } = await open({
    input: event => {
      sent.push(event);
      return new Promise<void>(resolve => acks.push(resolve));
    },
  });
  for (let i = 0; i < 36; i++) {
    expect(connection.send({ kind: "keydown", code: "KeyA", modifiers: 0 })).toBe(true);
  }
  expect(connection.send({ kind: "keydown", code: "KeyB", modifiers: 0 })).toBe(false);
  expect(failures).toEqual([]);
  expect(connection.hasHealthyPlayback()).toBe(false);
  while (acks.length) { acks.shift()!(); await Bun.sleep(0); }
  expect(sent.at(-1)?.kind).toBe("release");
  expect(failures).toEqual([]);
  present(300);
  expect(connection.send(down)).toBe(true);
});
