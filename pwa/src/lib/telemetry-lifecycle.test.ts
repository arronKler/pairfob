import { expect, test } from "bun:test";
import { happy, resetBoardTestDOM } from "../../test-support/dom";

await resetBoardTestDOM();
const { track, setTelemetrySender, resetTelemetry } = await import("./telemetry");

test("pagehide and visibility loss flush once, including events emitted after hiding", () => {
  const batches: string[] = [];
  setTelemetrySender(body => batches.push(JSON.parse(body).events[0].name));
  try {
    track("pwa_boot");
    happy.dispatchEvent(new happy.Event("pagehide"));
    expect(batches).toEqual(["pwa_boot"]);
    track("pwa_live");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    happy.document.dispatchEvent(new happy.Event("visibilitychange"));
    happy.dispatchEvent(new happy.Event("pagehide"));
    expect(batches).toEqual(["pwa_boot", "pwa_live"]);
    track("pwa_disconnect");
    expect(batches).toEqual(["pwa_boot", "pwa_live", "pwa_disconnect"]);
  } finally {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    resetTelemetry();
    setTelemetrySender(null);
  }
});
