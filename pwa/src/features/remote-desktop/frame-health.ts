import type { DesktopObservation } from "../../lib/protocol/remote-desktop";

const inputWindow = 1800, recoveryInterval = 2000;
const streamTimeout = 6500, firstFrameTimeout = 15000;

export class DesktopFrameHealth {
  private lastFrame?: number;
  private stamp?: number;
  private lastProof = -Infinity;
  private validAfter = -Infinity;
  private freshFrame = false;
  private proofMatches = false;
  private supported = false;
  private lastRecovery = -Infinity;
  constructor(private opened: number) {}

  requireFreshEvidence(now: number) {
    this.validAfter = now;
    this.freshFrame = false;
    this.proofMatches = false;
  }

  presented(now: number, stamp?: number) {
    this.lastFrame = now;
    this.freshFrame = now >= this.validAfter;
    if (this.stamp !== stamp) this.proofMatches = false;
    this.stamp = stamp;
  }

  // Legacy receivers can verify playback progress without RTP metadata.
  playbackProgress(now: number) {
    if (!this.observe) this.presented(now, this.stamp);
  }

  get observe() { return this.supported && this.stamp !== undefined; }

  observed(state: DesktopObservation | void, sentAt: number) {
    this.supported = !!state;
    this.proofMatches = !!state && state.healthy && this.stamp === state.rtp_time;
    if (this.proofMatches) this.lastProof = sentAt;
  }

  allowsInput(now: number) {
    if (this.lastFrame === undefined) return false;
    const evidence = Math.max(this.freshFrame ? this.lastFrame : -Infinity, this.proofMatches ? this.lastProof : -Infinity);
    return evidence >= this.validAfter && now - evidence <= inputWindow;
  }

  expired(now: number) {
    if (this.lastFrame === undefined) return now - this.opened > firstFrameTimeout;
    return now - Math.max(this.lastFrame, this.lastProof) > streamTimeout;
  }

  requestKeyframe(now: number) {
    if (!this.observe || this.allowsInput(now) || now - this.lastRecovery < recoveryInterval) return false;
    this.lastRecovery = now;
    return true;
  }
}
