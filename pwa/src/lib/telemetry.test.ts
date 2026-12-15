import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  encodeBeaconBody,
  flushTelemetry,
  resetTelemetry,
  sanitizeBeaconEvent,
  setTelemetrySender,
  track,
} from "./telemetry.ts";

afterEach(() => {
  resetTelemetry();
  setTelemetrySender(null);
  jest.useRealTimers();
});

describe("PWA telemetry", () => {
  test("only allowlisted names and token-shaped fields survive", () => {
    expect(sanitizeBeaconEvent("pwa_boot", { result: "ok", extra: "connect" })).toEqual({
      name: "pwa_boot",
      result: "ok",
      extra: "connect",
    });
    expect(sanitizeBeaconEvent("enroll", { result: "ok" })).toBeNull();
    expect(sanitizeBeaconEvent("pwa_boot", { result: "jg_" + "aa".repeat(16) })).toEqual({ name: "pwa_boot" });
    expect(sanitizeBeaconEvent("pwa_pairing_start", { extra: "qr code" })).toEqual({ name: "pwa_pairing_start" });
    expect(sanitizeBeaconEvent("pwa_agent_trace", { result: "content", extra: "lt_100ms" })).toEqual({
      name: "pwa_agent_trace",
      result: "content",
      extra: "lt_100ms",
    });
    expect(sanitizeBeaconEvent("pwa_p2p", { result: "failed", extra: "ice_timeout" })).toEqual({
      name: "pwa_p2p",
      result: "failed",
      extra: "ice_timeout",
    });
    expect(encodeBeaconBody([{ name: "pwa_live" }])).toBe(JSON.stringify({ v: 2, events: [{ name: "pwa_live" }] }));
  });

  test("groups connection events without extending the first event's deadline", () => {
    jest.useFakeTimers();
    const batches: string[][] = [];
    setTelemetrySender(body => batches.push(JSON.parse(body).events.map((event: { name: string }) => event.name)));
    const events = ["pwa_boot", "pwa_resume", "pwa_live", "pwa_p2p", "pwa_p2p", "pwa_p2p"];
    for (const event of events) {
      track(event);
      expect(batches).toHaveLength(0);
      jest.advanceTimersByTime(500);
    }
    expect(batches).toEqual([events]);
  });

  test("sends full batches immediately and a final flush never duplicates events", () => {
    jest.useFakeTimers();
    const batches: number[] = [];
    setTelemetrySender(body => batches.push(JSON.parse(body).events.length));
    for (let i = 0; i < 17; i++) track("pwa_live");
    expect(batches).toEqual([8, 8]);
    flushTelemetry();
    flushTelemetry();
    jest.advanceTimersByTime(5000);
    expect(batches).toEqual([8, 8, 1]);
  });

  test("flushes a first-party JSON beacon without pairing secrets", () => {
    const bodies: string[] = [];
    setTelemetrySender((body) => bodies.push(body));
    track("pwa_pairing_start", { extra: "manual" });
    track("pwa_pairing_result", { result: "unpaired", extra: "manual" });
    track("enroll", { result: "ok" });
    flushTelemetry();
    expect(bodies).toHaveLength(1);
    const parsed = JSON.parse(bodies[0]) as { v: number; events: Array<{ name: string; result?: string; extra?: string }> };
    expect(parsed).toEqual({
      v: 2,
      events: [
        { name: "pwa_pairing_start", extra: "manual" },
        { name: "pwa_pairing_result", result: "unpaired", extra: "manual" },
      ],
    });
    expect(bodies[0]).not.toContain("jg_");
    expect(bodies[0]).not.toContain("pair_ticket");
    expect(bodies[0]).not.toContain("d_");
  });
});
