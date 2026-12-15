import { afterEach, describe, expect, test } from "bun:test";
import { setLang } from "./i18n.ts";
import { p2pCandidateSummaryText, p2pFailureReason } from "./p2p-diagnostics.ts";

afterEach(() => {
  setLang("zh");
});

describe("p2p diagnostics copy", () => {
  test("distinguishes STUN timeout, NAT/UDP blocked, and unsupported WebRTC in EN and ZH", () => {
    for (const lang of ["zh", "en"] as const) {
      setLang(lang);
      const unsupported = p2pFailureReason({
        p2pEnabled: true,
        networkMode: "auto",
        lastP2PFailure: "unsupported",
      });
      const stunTimeout = p2pFailureReason({
        p2pEnabled: true,
        networkMode: "auto",
        lastP2PFailure: "ice_timeout",
      });
      const hostOnlyChannel = p2pFailureReason({
        p2pEnabled: true,
        networkMode: "auto",
        lastP2PFailure: "channel_timeout",
        lastP2PCandidates: { host: 2, srflx: 0, relay: 0 },
      });
      const srflxChannel = p2pFailureReason({
        p2pEnabled: true,
        networkMode: "auto",
        lastP2PFailure: "channel_timeout",
        lastP2PCandidates: { host: 2, srflx: 1, relay: 0 },
      });
      expect(unsupported).toContain("WebRTC");
      expect(stunTimeout).toContain("STUN");
      expect(hostOnlyChannel).toContain("STUN");
      expect(srflxChannel).toContain("NAT");
      expect(hostOnlyChannel).not.toBe(srflxChannel);
      expect(p2pCandidateSummaryText({ host: 2, srflx: 1, relay: 0 })).toContain("2");
    }
  });

  test("explains origin kill-switch or relay-only mode when includeConfigState is enabled", () => {
    setLang("en");
    expect(p2pFailureReason({
      p2pEnabled: false,
      networkMode: "auto",
      lastP2PFailure: null,
    }, { includeConfigState: true })).toContain("unavailable on this site");
    expect(p2pFailureReason({
      p2pEnabled: true,
      networkMode: "relay",
      lastP2PFailure: null,
    }, { includeConfigState: true })).toContain("Relay-only");
    expect(p2pFailureReason({
      p2pEnabled: true,
      networkMode: "auto",
      sessionTransport: "p2p",
      lastP2PFailure: "ice_timeout",
    }, { includeConfigState: true })).toBe("");
  });
});
