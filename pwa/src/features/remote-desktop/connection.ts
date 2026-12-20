import { waitForDirectICE } from "../../lib/protocol/direct-peer";
import { ProtocolError } from "../../lib/protocol/errors";
import { directIceServers } from "../../lib/protocol/ice-servers";
import { DesktopInputQueue } from "./input-queue";
import type {
  DesktopEvent,
  DesktopQuality,
  DesktopQualityResult,
  DesktopRPC,
  DesktopSelectSourceResult,
  DesktopSourcesResult,
} from "../../lib/protocol/remote-desktop";
import { t } from "../../lib/i18n";

import { DesktopFrameHealth } from "./frame-health";
import { DesktopMetrics } from "./desktop-metrics";
import { confirmMediaEnd, isDesktopEndStatus } from "./media-end";

const ICE_DISCONNECT_GRACE_MS = 3500;
const MAX_TRANSIENT_PING_FAILURES = 2;

export class DesktopConnection {
  private peer: RTCPeerConnection;
  private stopped = false;
  private requested = false;
  private mediaOpened = false;
  private ending = false;
  private closeReceipt?: Promise<void>;
  private heartbeat = 0;
  private opening = 0;
  private disconnectGrace = 0;
  private restartAbort: AbortController | null = null;
  private restartAttemptedForOutage = false;
  private restartUnsupported = false;
  private negotiatedAudio = false;
  private reconfigureUnsupported = false;
  private input: DesktopInputQueue;
  private checkingFrames = false;
  private health = new DesktopFrameHealth(performance.now());
  private readonly metrics = new DesktopMetrics();
  private encodeMS?: number;
  private lastMeasuredStamp?: number;
  private measuredAt = -Infinity;
  private control = false;
  private paused = false;
  private frameCallback = 0;
  private frameCount: number | undefined = 0;
  private evidenceEpoch = 0;
  private pinging = false;
  private consecutivePingFailures = 0;
  private stalled = false;
  private hasPresented = false;
  private abort = new AbortController();

  constructor(
    private rpc: DesktopRPC,
    private video: HTMLVideoElement,
    private failed: (message: string, code?: string) => void,
    private onStallChange?: (stalled: boolean) => void,
  ) {
    this.input = new DesktopInputQueue(
      event => this.writeInput(event),
      error => {
        if (error instanceof ProtocolError && (error.code === "kicked" || error.code === "forbidden" || error.message.startsWith("[reason:"))) {
          this.fail(error.message, error.code);
        } else {
          void this.finishMedia(t("desktop.ended"), error instanceof ProtocolError ? error.code : undefined);
        }
      },
      () => {
        if (!this.stopped && !this.ending) this.requireFreshEvidence();
      },
    );
    this.peer = new RTCPeerConnection({ iceServers: directIceServers() });
    const stream = new MediaStream();
    this.video.srcObject = stream;
    this.peer.ontrack = ({ track }) => {
      stream.addTrack(track);
      track.onended = () => void this.finishMedia(t("desktop.ended"));
    };
    this.peer.onconnectionstatechange = () => {
      if (this.stopped || this.ending) return;
      const state = this.peer.connectionState;
      if (state === "connected") {
        this.restartAttemptedForOutage = false;
        if (this.disconnectGrace) this.requireFreshEvidence();
        this.clearDisconnectGrace();
        this.syncStall(performance.now());
        return;
      }
      if (state === "disconnected") {
        // Mobile Wi-Fi/5G handoffs often dip through transient "disconnected" before
        // recovering. Pause input, attempt one bounded ICE restart, and allow a brief
        // grace window before tearing down (paused while DesktopRestart is in flight).
        if (!this.disconnectGrace) {
          this.requireFreshEvidence();
          this.scheduleDisconnectGrace();
        }
        if (!this.restartAttemptedForOutage) {
          this.restartAttemptedForOutage = true;
          void this.attemptIceRestart();
        }
        return;
      }
      if (state === "failed" || state === "closed") {
        this.abortIceRestart();
        void this.finishMedia(t("desktop.ended"), state);
      }
    };
  }

  async start(
    control: boolean,
    audio: boolean,
    quality: DesktopQuality,
    approved: (name: string, meta?: { sourceId?: string; quality?: DesktopQuality }) => void,
    display?: string,
  ) {
    try {
      await this.openMedia(control, audio, quality, approved, display);
    } catch (error) {
      // Closing a pending offer, answer or play() may reject its promise after
      // the host has already supplied the authoritative end to the same viewer.
      if (!this.stopped && !this.ending) throw error;
    }
  }

  private async openMedia(
    control: boolean,
    audio: boolean,
    quality: DesktopQuality,
    approved: (name: string, meta?: { sourceId?: string; quality?: DesktopQuality }) => void,
    display?: string,
  ) {
    this.negotiatedAudio = audio;
    this.peer.addTransceiver("video", { direction: "recvonly" });
    if (audio) this.peer.addTransceiver("audio", { direction: "recvonly" });
    await this.peer.setLocalDescription(await this.peer.createOffer());
    await waitForDirectICE(this.peer, this.abort.signal, 4500);
    if (this.stopped) return;
    const offer = this.peer.localDescription;
    if (!offer || !offer.sdp.includes("a=candidate:")) throw new Error(t("desktop.direct"));
    this.requested = true;
    const result = await this.rpc.open(offer.sdp, control, audio, quality, display);
    if (this.stopped || this.ending) return;
    this.mediaOpened = true;
    await this.peer.setRemoteDescription({ type: "answer", sdp: result.sdp });
    if (this.stopped || this.ending) return;
    approved(result.display, { sourceId: result.source_id, quality: result.quality });
    this.control = control;
    this.health = new DesktopFrameHealth(performance.now());
    const frame: VideoFrameRequestCallback = (now, metadata) => {
      if (this.stopped || this.ending) return;
      if (this.peer.connectionState === "connected") {
        this.hasPresented = true;
        this.health.presented(Math.min(now, metadata.presentationTime ?? now), metadata.rtpTimestamp);
        this.syncStall(now);
        this.metrics.frame(now, metadata);
      }
      this.frameCallback = this.video.requestVideoFrameCallback(frame);
    };
    if (typeof this.video.requestVideoFrameCallback === "function") this.frameCallback = this.video.requestVideoFrameCallback(frame);
    this.opening = window.setTimeout(() => {
      if (!this.video.videoWidth) void this.finishMedia(t("desktop.noVideo"));
    }, 15000);
    this.heartbeat = window.setInterval(() => {
      if (this.ending) return;
      this.sampleDecodedFrames();
      const now = performance.now();
      if (!this.restartAbort && this.health.expired(now)) return void this.finishMedia(t("desktop.noVideo"));
      this.syncStall(now);
      if (this.pinging) return;
      this.pinging = true;
      const epoch = this.evidenceEpoch;
      void this.rpc.ping(this.health.observe, this.health.requestKeyframe(now)).then(state => {
        if (this.stopped || this.ending) return;
        this.consecutivePingFailures = 0;
        if (epoch === this.evidenceEpoch && this.peer.connectionState === "connected") this.health.observed(state, now);
        if (state && state.rtp_time !== this.lastMeasuredStamp) {
          this.lastMeasuredStamp = state.rtp_time;
          this.measuredAt = now;
          this.encodeMS = state.encode_ms;
        }
        this.syncStall(performance.now());
      }).catch(err => {
        if (this.stopped) return;
        const code = err instanceof ProtocolError ? err.code : undefined;
        if (isDesktopEndStatus(err)) {
          void this.finishMedia(t("desktop.ended"), "disconnected");
          return;
        }
        if (err instanceof ProtocolError && (code === "kicked" || code === "forbidden" || code === "unknown_outcome" ||
            code === "conflict" || code === "unsupported" || err.message.startsWith("[reason:"))) {
          this.fail(err.message, code);
          return;
        }
        this.consecutivePingFailures += 1;
        if (code === "disconnected" || this.consecutivePingFailures >= MAX_TRANSIENT_PING_FAILURES) {
          void this.finishMedia(t("desktop.ended"), code);
        }
      }).finally(() => { this.pinging = false; });
    }, 1000);
    try {
      await this.video.play();
    } catch (error) {
      if (this.stopped || this.ending) return;
      const isNotAllowed = (err: unknown) =>
        (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "NotAllowedError")
        || (err instanceof Error && err.name === "NotAllowedError");
      if (!isNotAllowed(error)) throw error;
      this.video.muted = true;
      try {
        await this.video.play();
      } catch (retryError) {
        if (this.stopped || this.ending) return;
        if (!isNotAllowed(retryError)) throw retryError;
      }
    }
  }

  private sampleDecodedFrames() {
    if (this.health.observe || this.ending || this.peer.connectionState !== "connected") return;
    const epoch = this.evidenceEpoch;
    // Older receivers can report decoded frames even without video frame callbacks.
    const note = (count: number | undefined) => {
      if (this.stopped || this.ending || epoch !== this.evidenceEpoch || count === undefined) return;
      const previous = this.frameCount;
      this.frameCount = count;
      if (previous !== undefined && count > previous) {
        this.hasPresented = true;
        const now = performance.now();
        this.health.playbackProgress(now);
        this.syncStall(now);
      }
    };
    const quality = this.video.getVideoPlaybackQuality?.();
    if (quality && quality.totalVideoFrames > 0) {
      note(quality.totalVideoFrames - quality.droppedVideoFrames);
      return;
    }
    if (this.checkingFrames) return;
    this.checkingFrames = true;
    void this.peer.getStats().then(report => {
      report.forEach(stat => {
        if (stat.type === "inbound-rtp" && (stat.kind === "video" || stat.mediaType === "video")) note(stat.framesDecoded);
      });
    }).catch(() => {}).finally(() => { this.checkingFrames = false; });
  }

  async statistics() {
    const report = await this.peer.getStats();
    const encodeMS = performance.now() - this.measuredAt < 2000 ? this.encodeMS : undefined;
    return this.metrics.sample(report, this.video, encodeMS);
  }

  private setStalled(next: boolean) {
    if (this.stalled === next) return;
    this.stalled = next;
    this.onStallChange?.(next);
  }

  get confirmingEnd() { return this.ending && !this.stopped; }

  hasHealthyPlayback(now = performance.now()) {
    return !this.stopped && !this.ending && !this.disconnectGrace && this.peer.connectionState === "connected" && this.health.allowsInput(now);
  }

  private requireFreshEvidence() {
    this.evidenceEpoch++;
    this.frameCount = undefined;
    this.health.requireFreshEvidence(performance.now());
    this.pauseInput();
    if (this.hasPresented) this.setStalled(true);
  }

  private syncStall(now: number) {
    if (!this.hasHealthyPlayback(now)) {
      this.pauseInput();
      if (this.hasPresented) this.setStalled(true);
      return;
    }
    this.setStalled(false);
  }

  private pauseInput() {
    if (!this.control || this.paused) return;
    this.paused = true;
    this.input.release();
  }

  private async writeInput(event: DesktopEvent) {
    // An acknowledgement can drain queued work before connectionstatechange fires.
    if (event.kind !== "release" && !this.hasHealthyPlayback()) {
      this.pauseInput();
      return;
    }
    try {
      await this.rpc.input(event);
    } catch (error) {
      // The Mac observed the media outage first. Discard queued work while the
      // original control epoch remains live. No rejected input is replayed.
      if (!(error instanceof ProtocolError && error.code === "backpressure")) throw error;
      if (!this.stopped && !this.ending) this.requireFreshEvidence();
    }
  }

  send(event: DesktopEvent) {
    if (this.stopped || this.ending || !this.control || this.peer.connectionState !== "connected") return false;
    const now = performance.now();
    if (!this.health.allowsInput(now)) this.sampleDecodedFrames();
    if (!this.video.videoWidth || this.video.readyState < 2 || !this.hasHealthyPlayback(now)) {
      this.pauseInput();
      if (this.hasPresented && !this.health.allowsInput(now)) this.setStalled(true);
      return false;
    }
    this.paused = false;
    this.setStalled(false);
    return this.input.send(event);
  }

  async readClipboard(): Promise<string> {
    if (this.stopped || this.ending || !this.mediaOpened) throw new ProtocolError("disconnected");
    if (!this.control) throw new ProtocolError("forbidden");
    if (!this.rpc.clipboardRead) throw new ProtocolError("unsupported");
    return this.rpc.clipboardRead();
  }

  async writeClipboard(text: string): Promise<void> {
    if (this.stopped || this.ending || !this.mediaOpened) throw new ProtocolError("disconnected");
    if (!this.control) throw new ProtocolError("forbidden");
    if (!this.rpc.clipboardWrite) throw new ProtocolError("unsupported");
    await this.rpc.clipboardWrite(text);
  }

  get canListSources() {
    return !this.stopped && !this.ending && this.mediaOpened && Boolean(this.rpc.sources);
  }

  async listSources(): Promise<DesktopSourcesResult | null> {
    if (this.stopped || this.ending || !this.mediaOpened || !this.rpc.sources) return null;
    try {
      return await this.rpc.sources();
    } catch (error) {
      if (error instanceof ProtocolError && (error.code === "unknown_op" || error.code === "unsupported")) {
        return null;
      }
      throw error;
    }
  }

  async selectSource(sourceId: string): Promise<DesktopSelectSourceResult> {
    if (this.stopped || this.ending || !this.mediaOpened) throw new ProtocolError("disconnected");
    if (!this.rpc.selectSource) throw new ProtocolError("unsupported");
    if (this.control) this.input.release();
    try {
      return await this.rpc.selectSource(sourceId);
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "unknown_op") {
        this.reconfigureUnsupported = true;
      }
      throw error;
    }
  }

  async setQuality(opts: { quality?: DesktopQuality; audio?: boolean }): Promise<DesktopQualityResult> {
    if (this.stopped || this.ending || !this.mediaOpened) throw new ProtocolError("disconnected");
    if (opts.audio === true && !this.negotiatedAudio) {
      throw new ProtocolError("conflict", "audio track not negotiated");
    }
    if (this.reconfigureUnsupported || !this.rpc.setQuality) {
      throw new ProtocolError("unsupported");
    }
    try {
      return await this.rpc.setQuality(opts);
    } catch (error) {
      if (error instanceof ProtocolError && (error.code === "unknown_op" || error.code === "unsupported")) {
        this.reconfigureUnsupported = true;
      }
      throw error;
    }
  }

  private abortIceRestart() {
    this.restartAbort?.abort();
    this.restartAbort = null;
  }

  private async attemptIceRestart() {
    if (this.stopped || this.ending || !this.mediaOpened || this.restartUnsupported || this.restartAbort || !this.rpc.restart) return;
    const restartController = new AbortController();
    this.restartAbort = restartController;
    const signal = restartController.signal;
    const recovered = () => this.peer.connectionState === "connected";
    try {
      const offer = await this.peer.createOffer({ iceRestart: true });
      if (signal.aborted || this.stopped || this.ending || this.peer.connectionState !== "disconnected") return;
      await this.peer.setLocalDescription(offer);
      if (signal.aborted || recovered()) return;
      await waitForDirectICE(this.peer, signal, 2500, { settleMs: 250, localMs: 1200 });
      if (signal.aborted || recovered()) return;
      const local = this.peer.localDescription;
      if (!local || !local.sdp.includes("a=candidate:")) return;
      // The Mac has adopted this offer. Even if the old network path has
      // recovered in the meantime, finish the same signaling transaction.
      const answer = await this.rpc.restart(local.sdp);
      if (signal.aborted) return;
      await this.peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (error) {
      if (signal.aborted || this.stopped || this.ending) return;
      if (isDesktopEndStatus(error)) {
        void this.finishMedia(t("desktop.ended"), "disconnected");
        return;
      }
      const code = error instanceof ProtocolError ? error.code : undefined;
      if (error instanceof ProtocolError && (code === "unknown_op" || code === "unsupported")) {
        this.restartUnsupported = true;
        return;
      }
      if (error instanceof ProtocolError && (code === "kicked" || code === "forbidden" || error.message.startsWith("[reason:"))) {
        this.fail(error.message, code);
        return;
      }
    } finally {
      if (!signal.aborted && this.peer.signalingState === "have-local-offer") {
        await this.peer.setLocalDescription({ type: "rollback" }).catch(() => {});
      }
      if (this.restartAbort === restartController) this.restartAbort = null;
      if (!this.stopped && !this.ending && this.peer.connectionState === "disconnected" && !this.disconnectGrace) {
        this.scheduleDisconnectGrace();
      }
    }
  }

  private scheduleDisconnectGrace() {
    if (this.disconnectGrace) return;
    this.disconnectGrace = window.setTimeout(() => {
      this.disconnectGrace = 0;
      if (this.stopped || this.ending || this.peer.connectionState === "connected") return;
      if (this.restartAbort) return;
      void this.finishMedia(t("desktop.ended"), "disconnected");
    }, ICE_DISCONNECT_GRACE_MS);
  }

  private clearDisconnectGrace() {
    if (!this.disconnectGrace) return;
    clearTimeout(this.disconnectGrace);
    this.disconnectGrace = 0;
  }

  private closeHost() {
    return this.closeReceipt ??= this.rpc.close();
  }

  private async finishMedia(message: string, code?: string) {
    if (this.stopped || this.ending) return;
    this.ending = true;
    this.abortIceRestart();
    this.requireFreshEvidence();
    const cause = this.requested ? await confirmMediaEnd(this.rpc, () => this.closeHost()) : undefined;
    this.fail(cause && cause.code !== "unconfirmed_end" ? cause.message : message, cause?.code ?? code);
  }

  private fail(message: string, code?: string) {
    if (this.stopped) return;
    this.close();
    this.failed(message, code);
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.setStalled(false);
    this.abortIceRestart();
    this.abort.abort();
    clearInterval(this.heartbeat);
    clearTimeout(this.opening);
    this.clearDisconnectGrace();
    if (this.frameCallback) this.video.cancelVideoFrameCallback(this.frameCallback);
    this.input.close();
    if (this.requested) void this.closeHost().catch(() => {});
    this.peer.close();
    this.video.srcObject = null;
  }
}
