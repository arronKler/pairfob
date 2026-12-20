import { afterEach, describe, expect, test } from "bun:test";
import { connectionDiagnostics } from "./connection-diagnostics.ts";
import {
  DIRECT_ICE_LOCAL_MS,
  DIRECT_ICE_SETTLE_MS,
  DirectError,
  createDirectOffer,
  directFailureDiagnostic,
  parseDirectAnswer,
  parseDirectRestartAnswer,
  summarizeDirectCandidates,
  waitForDirectICE,
} from "./direct-peer.ts";
import { ProtocolError } from "./errors.ts";
import { setOriginIceServers } from "./ice-servers.ts";

class FakeICEPeer {
  iceGatheringState: RTCIceGatheringState = "gathering";
  localDescription: RTCSessionDescription | null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(sdp = "v=0\r\n") {
    this.localDescription = { type: "offer", sdp, toJSON: () => ({ type: "offer", sdp }) };
  }

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  /** The browser adds the address to the description, then announces it. */
  gather(kind: "host" | "srflx" | "relay"): void {
    const extra = kind === "host" ? "" : " raddr 0.0.0.0 rport 0";
    const sdp = `${this.localDescription!.sdp}a=candidate:1 1 UDP 1 192.0.2.1 5000 typ ${kind}${extra}\r\n`;
    this.localDescription = { type: "offer", sdp, toJSON: () => ({ type: "offer", sdp }) };
    for (const listener of this.listeners.get("icecandidate") ?? []) {
      listener({ type: "icecandidate", candidate: {} } as unknown as Event);
    }
  }

  complete(): void {
    this.iceGatheringState = "complete";
    for (const listener of this.listeners.get("icegatheringstatechange") ?? []) {
      listener({ type: "icegatheringstatechange" } as Event);
    }
  }
}

describe("direct peer answer boundary", () => {
  const attemptId = "p2p_0123456789abcdef";
  const valid = {
    attempt_id: attemptId,
    route_id: "00112233445566778899aabbccddeeff",
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
  };

  test("accepts the exact attempt, route, and application SDP", () => {
    const answer = parseDirectAnswer(valid, attemptId);
    expect(answer.attemptId).toBe(attemptId);
    expect(answer.routeId.length).toBe(16);
    expect(answer.sdp).toBe(valid.sdp);
  });

  test("rejects substituted or ambiguous answers", () => {
    for (const value of [
      { ...valid, attempt_id: "p2p_abcdef0123456789" },
      { ...valid, route_id: valid.route_id.toUpperCase() },
      { ...valid, route_id: "00" },
      { ...valid, sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
      { ...valid, extra: true },
    ]) {
      try {
        parseDirectAnswer(value, attemptId);
        throw new Error("accepted invalid answer");
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolError);
      }
    }
  });
});

describe("direct restart answer boundary", () => {
  const attemptId = "p2p_0123456789abcdef";
  const valid = {
    attempt_id: attemptId,
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
  };

  test("accepts attempt and application SDP without a new route", () => {
    expect(parseDirectRestartAnswer(valid, attemptId)).toEqual({ attemptId, sdp: valid.sdp });
  });

  test("rejects a restart answer that still carries a route_id", () => {
    expect(() => parseDirectRestartAnswer({ ...valid, route_id: "00112233445566778899aabbccddeeff" }, attemptId)).toThrow(ProtocolError);
  });
});

describe("direct ICE gathering", () => {
  test("uses already gathered candidates when STUN gathering does not finish", async () => {
    const peer = new FakeICEPeer("v=0\r\na=candidate:1 1 UDP 1 192.0.2.1 5000 typ host\r\n");
    await expect(waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, 5)).resolves.toBe("partial");
  });

  test("a restarted offer can precede the browser's new gathering event", async () => {
    const peer = Object.assign(new FakeICEPeer(), { currentRemoteDescription: { type: "answer" } });
    peer.iceGatheringState = "complete";
    const waiting = waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, 100);
    peer.iceGatheringState = "gathering";
    peer.gather("host");
    peer.complete();
    await expect(waiting).resolves.toBe("complete");
  });

  test("prefers a completed candidate set", async () => {
    const peer = new FakeICEPeer("v=0\r\na=candidate:1 1 UDP 1 192.0.2.1 5000 typ host\r\n");
    const waiting = waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, 50);
    peer.complete();
    await expect(waiting).resolves.toBe("complete");
  });

  test("reports a bounded diagnostic when no candidate appears", async () => {
    const peer = new FakeICEPeer();
    const error = await waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, 5).catch((caught) => caught);
    expect(error).toBeInstanceOf(DirectError);
    expect(directFailureDiagnostic(error)).toBe("ice_timeout");
  });

  const wait = (peer: FakeICEPeer, pace: { settleMs: number; localMs: number }, timeoutMs = 400) => {
    const started = performance.now();
    return waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, timeoutMs, pace)
      .then((result) => ({ result, ms: performance.now() - started }));
  };

  test("a reflexive address sends the offer without waiting for the interfaces STUN never answers", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 20, localMs: 300 });
    peer.gather("host");
    peer.gather("srflx");
    const { result, ms } = await waiting;
    expect(result).toBe("reflexive");
    expect(ms).toBeLessThan(200);
    expect(connectionDiagnostics().at(-1)).toMatchObject({ event: "ice_gathered", reason: "reflexive", transport: "p2p" });
  });

  test("a relay candidate also triggers the early reflexive settle window", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 20, localMs: 300 });
    peer.gather("host");
    peer.gather("relay");
    const { result, ms } = await waiting;
    expect(result).toBe("reflexive");
    expect(ms).toBeLessThan(200);
  });

  test("the offer carries an address that arrives while the first reflexive one settles", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 30, localMs: 300 });
    peer.gather("srflx");
    await Bun.sleep(5);
    peer.gather("host");
    await waiting;
    expect(peer.localDescription!.sdp.match(/a=candidate:/g)).toHaveLength(2);
  });

  test("local addresses alone wait for STUN, then go once it has had its chances", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 5, localMs: 60 });
    peer.gather("host");
    const { result, ms } = await waiting;
    expect(result).toBe("local");
    expect(ms).toBeGreaterThanOrEqual(55);
    expect(ms).toBeLessThan(300);
  });

  test("a first address that arrives after STUN's chances goes at once", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 5, localMs: 20 });
    await Bun.sleep(50);
    peer.gather("host");
    const { result, ms } = await waiting;
    expect(result).toBe("local");
    expect(ms).toBeLessThan(200);
  });

  test("a gather that completes while a reflexive address settles is reported complete", async () => {
    const peer = new FakeICEPeer();
    const waiting = wait(peer, { settleMs: 50, localMs: 300 });
    peer.gather("srflx");
    peer.complete();
    expect((await waiting).result).toBe("complete");
  });

  test("cancelling during the settle rejects and leaves no timer to resolve it later", async () => {
    const peer = new FakeICEPeer();
    const controller = new AbortController();
    const waiting = waitForDirectICE(peer as unknown as RTCPeerConnection, controller.signal, 400, { settleMs: 20, localMs: 300 })
      .then((result) => result, (error) => directFailureDiagnostic(error));
    peer.gather("srflx");
    controller.abort();
    expect(await waiting).toBe("cancelled");
    await Bun.sleep(40);
    expect(connectionDiagnostics().at(-1)).toMatchObject({ event: "ice_gathered", reason: "cancelled" });
  });

  test("the shipped pace settles within the negotiation budget and asks STUN first", () => {
    expect(DIRECT_ICE_SETTLE_MS).toBeLessThan(DIRECT_ICE_LOCAL_MS);
    expect(DIRECT_ICE_LOCAL_MS).toBeGreaterThanOrEqual(1_750);
    expect(DIRECT_ICE_LOCAL_MS + DIRECT_ICE_SETTLE_MS).toBeLessThan(8_000);
  });

  test("rejects a completed gather that has no usable candidate", async () => {
    const peer = new FakeICEPeer();
    const waiting = waitForDirectICE(peer as unknown as RTCPeerConnection, undefined, 50);
    peer.complete();
    const error = await waiting.catch((caught) => caught);
    expect(directFailureDiagnostic(error)).toBe("ice_failed");
    expect((error as DirectError).candidates).toEqual({ host: 0, srflx: 0, relay: 0 });
  });

  test("summarizes gathered candidate kinds without retaining IPs or SDP", () => {
    const sdp = [
      "v=0",
      "a=candidate:1 1 UDP 2122260223 192.0.2.10 5000 typ host",
      "a=candidate:2 1 UDP 2122194687 198.51.100.1 5001 typ host",
      "a=candidate:3 1 UDP 1686052607 203.0.113.5 6000 typ srflx raddr 192.0.2.10 rport 5000",
      "a=candidate:4 1 UDP 41885439 203.0.113.9 3478 typ relay raddr 203.0.113.5 rport 6000",
    ].join("\r\n");
    expect(summarizeDirectCandidates(sdp)).toEqual({ host: 2, srflx: 1, relay: 1 });
    expect(summarizeDirectCandidates(undefined)).toEqual({ host: 0, srflx: 0, relay: 0 });
  });
});

describe("createDirectOffer ICE config", () => {
  const originalRTC = globalThis.RTCPeerConnection;

  afterEach(() => {
    setOriginIceServers(undefined);
    if (originalRTC === undefined) delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalRTC;
  });

  test("passes directIceServers() (default and origin-supplied) to RTCPeerConnection", async () => {
    const seenConfigs: RTCConfiguration[] = [];
    class FakeOfferPeer extends FakeICEPeer {
      constructor(config: RTCConfiguration) {
        super("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n");
        seenConfigs.push(config);
      }
      createDataChannel() {
        return { close() {}, addEventListener() {}, removeEventListener() {} } as unknown as RTCDataChannel;
      }
      async createOffer() {
        return { type: "offer", sdp: this.localDescription!.sdp } as RTCSessionDescriptionInit;
      }
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = { type: "offer", sdp: desc.sdp!, toJSON: () => desc } as RTCSessionDescription;
        this.gather("host");
        this.gather("srflx");
        this.complete();
      }
      close() {}
    }
    globalThis.RTCPeerConnection = FakeOfferPeer as unknown as typeof RTCPeerConnection;

    const offer1 = await createDirectOffer();
    expect(seenConfigs[0]?.iceServers).toEqual([
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
    ]);
    expect(offer1.candidates).toEqual({ host: 1, srflx: 1, relay: 0 });
    offer1.close();

    setOriginIceServers([{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }]);
    const offer2 = await createDirectOffer();
    expect(seenConfigs[1]?.iceServers).toEqual([
      { urls: "turn:turn.example.com:3478", username: "u", credential: "p" },
    ]);
    offer2.close();
  });

  test("throws unsupported when RTCPeerConnection is unavailable", async () => {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    const error = await createDirectOffer().catch((caught) => caught);
    expect(error).toBeInstanceOf(DirectError);
    expect(directFailureDiagnostic(error)).toBe("unsupported");
  });
});
