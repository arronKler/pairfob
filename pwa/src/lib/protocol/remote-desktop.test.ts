import { expect, test } from "bun:test";
import { MAX_DESKTOP_CLIPBOARD_BYTES, bindDesktop, readDesktopObservation } from "./remote-desktop";
import type { SessionTransport } from "./session-transport";

test("desktop input and cleanup stay on one direct epoch", async () => {
  const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
  const direct = {
    kind: "p2p",
    async rpc(op: string, params: Record<string, unknown>) {
      calls.push({ op, params });
      return op === "DesktopOpen" ? { display: "Mac", sdp: "answer", audio: false, control: true } : {};
    },
  } as unknown as SessionTransport;
  let transport = direct;
  const desktop = bindDesktop(() => transport);
  expect(await desktop.open("offer", true, false, "motion")).toEqual({ display: "Mac", sdp: "answer" });
  await desktop.input({ kind: "text", text: "你好" });
  await desktop.input({ kind: "release" });
  const id = calls[0].params.operation_id;
  expect(calls[1].params).toMatchObject({ desktop_id: id, sequence: 1, operation_id: id + "_1" });
  expect(calls[2].params).toMatchObject({ desktop_id: id, sequence: 2, operation_id: id + "_2" });
  transport = { ...direct, kind: "relay" } as SessionTransport;
  expect(() => bindDesktop(() => transport)).toThrow("p2p_required");
  await expect(desktop.ping()).rejects.toThrow("disconnected");
  await expect(desktop.close()).rejects.toThrow("disconnected");
  transport = { ...direct } as SessionTransport;
  await expect(desktop.input({ kind: "release" })).rejects.toThrow("disconnected");
  expect(calls).toHaveLength(3);
});

test("immediate reconnect waits for the previous close receipt on the same direct transport", async () => {
  const calls: string[] = [];
  let released!: () => void;
  const transport = {
    kind: "p2p",
    async rpc(op: string) {
      calls.push(op);
      if (op === "DesktopClose") await new Promise<void>(resolve => { released = resolve; });
      return { sdp: "answer", display: "Mac", control: false, audio: false };
    },
  };
  const first = bindDesktop(() => transport);
  await first.open("offer1", false, false, "motion");
  const stopped = first.close();
  const next = bindDesktop(() => transport).open("offer2", false, false, "motion");
  expect(calls).toEqual(["DesktopOpen", "DesktopClose"]);
  released();
  await Promise.all([stopped, next]);
  expect(calls).toEqual(["DesktopOpen", "DesktopClose", "DesktopOpen"]);
});

test("desktop heartbeat negotiates observation with zero-safe RTP timestamps", async () => {
  const calls: object[] = [];
  const direct = { kind: "p2p", async rpc(_: string, args: object) {
    calls.push(args);
    return calls.length === 1 ? {} : { rtp_time: 0, healthy: true, encode_ms: 2.25 };
  } };
  const desktop = bindDesktop(() => direct);
  expect(await desktop.ping()).toBeUndefined();
  expect(await desktop.ping(true, true)).toEqual({ rtp_time: 0, healthy: true, encode_ms: 2.25 });
  expect(Object.keys(calls[0])).toEqual(["desktop_id"]);
  expect(calls[1]).toMatchObject({ observe: true, keyframe: true });
  expect(() => readDesktopObservation({ rtp_time: -1, healthy: true })).toThrow("bad_response");
});

test("desktop opens use an ordered namespace unique to each direct epoch", async () => {
  const ids: string[] = [];
  const transport = { kind: "p2p", async rpc(_: string, params: object) {
    ids.push((params as { operation_id: string }).operation_id);
    return { sdp: "answer", display: "Mac", control: false, audio: false };
  } };
  for (let i = 0; i < 150; i++) {
    await bindDesktop(() => transport).open("offer", false, false, "balanced");
  }
  const prefix = ids[0].slice(0, -1);
  expect(prefix).toMatch(/^op_rd1_[A-Za-z0-9_-]{16}_$/);
  expect(ids).toEqual(Array.from({ length: 150 }, (_, i) => prefix + (i + 1)));
  const replacement = { ...transport };
  await bindDesktop(() => replacement).open("offer", false, false, "balanced");
  expect(ids.at(-1)).toMatch(/^op_rd1_[A-Za-z0-9_-]{16}_1$/);
  expect(ids.at(-1)).not.toBe(ids[0]);
});

test("desktop restart and bidirectional clipboard RPCs match wire contracts and enforce limits", async () => {
  const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
  let closed = false;
  const transport = {
    kind: "p2p",
    async rpc(op: string, params: Record<string, unknown>) {
      calls.push({ op, params });
      if (op === "DesktopOpen") return { sdp: "answer", display: "Mac", control: true, audio: false };
      if (op === "DesktopRestart") return { sdp: "restart-answer" };
      if (op === "DesktopClipboardRead") return { text: "hello from mac" };
      return {};
    },
  };
  const desktop = bindDesktop(() => (closed ? null : transport));
  await desktop.open("offer", true, false, "balanced");
  const openId = calls[0].params.operation_id;

  expect(await desktop.restart("restart-offer")).toEqual({ sdp: "restart-answer" });
  expect(calls[1]).toEqual({ op: "DesktopRestart", params: { desktop_id: openId, sdp: "restart-offer" } });

  expect(await desktop.clipboardRead()).toBe("hello from mac");
  expect(calls[2]).toEqual({ op: "DesktopClipboardRead", params: { desktop_id: openId } });

  await desktop.clipboardWrite("paste to mac");
  expect(calls[3].op).toBe("DesktopClipboardWrite");
  expect(calls[3].params.desktop_id).toBe(openId);
  expect(calls[3].params.text).toBe("paste to mac");
  expect(calls[3].params.operation_id).toMatch(/^op_[A-Za-z0-9_-]{16,128}$/);

  await desktop.clipboardWrite("a".repeat(MAX_DESKTOP_CLIPBOARD_BYTES));
  await expect(desktop.clipboardWrite("x".repeat(MAX_DESKTOP_CLIPBOARD_BYTES + 1))).rejects.toMatchObject({ code: "too_large" });
  // Heavy JSON escaping (140 KiB of quotes < 192 KiB raw, but ~280 KiB marshaled > MAX_PLAINTEXT) must fail with too_large.
  await expect(desktop.clipboardWrite("\"".repeat(140 * 1024))).rejects.toMatchObject({ code: "too_large" });

  await desktop.input({ kind: "keydown", code: "ShiftLeft", modifiers: 1 });
  await desktop.input({ kind: "keyup", code: "ShiftLeft", modifiers: 0 });
  expect(calls[5].params).toMatchObject({ event: { kind: "keydown", code: "ShiftLeft", modifiers: 1 } });
  expect(calls[6].params).toMatchObject({ event: { kind: "keyup", code: "ShiftLeft", modifiers: 0 } });

  await desktop.close();
  await expect(desktop.restart("after-close")).rejects.toThrow("disconnected");
  await expect(desktop.clipboardRead()).rejects.toThrow("disconnected");
  await expect(desktop.clipboardWrite("x")).rejects.toThrow("disconnected");
  closed = true;
});

test("desktop open optional display and hot reconfigure RPCs match wire contracts and reject after close", async () => {
  const calls: Array<{ op: string; params: Record<string, unknown>; timeout: number }> = [];
  let nextReply: Record<string, unknown> | null = null;
  const transport = {
    kind: "p2p",
    async rpc(op: string, params: Record<string, unknown>, timeout: number) {
      calls.push({ op, params, timeout });
      if (nextReply) {
        const reply = nextReply;
        nextReply = null;
        return reply;
      }
      if (op === "DesktopOpen") {
        return {
          sdp: "answer",
          display: "Studio Display",
          source_id: "disp-2",
          quality: "detail",
          control: true,
          audio: true,
        };
      }
      if (op === "DesktopSources") {
        return {
          switchable: true,
          sources: [
            { id: "disp-1", name: "Built-in Retina", width: 3456, height: 2234, primary: true, active: false },
            { id: "disp-2", name: "Studio Display", width: 5120, height: 2880, primary: false, active: true },
          ],
        };
      }
      if (op === "DesktopSelectSource") {
        return { source_id: "disp-1", display: "Built-in Retina", width: 3456, height: 2234 };
      }
      if (op === "DesktopSetQuality") {
        return {
          quality: (params.quality as string | undefined) ?? "detail",
          audio: (params.audio as boolean | undefined) ?? true,
        };
      }
      return {};
    },
  };

  // Omitting or passing empty display must not send display field on DesktopOpen.
  const first = bindDesktop(() => transport);
  await first.open("offer-a", true, true, "detail", "");
  expect("display" in calls[0].params).toBe(false);
  await first.close();

  const desktop = bindDesktop(() => transport);
  const opened = await desktop.open("offer-b", true, true, "detail", "disp-2");
  expect(opened).toEqual({
    sdp: "answer",
    display: "Studio Display",
    source_id: "disp-2",
    quality: "detail",
  });
  const openCall = calls.find(c => c.op === "DesktopOpen" && c.params.sdp === "offer-b")!;
  expect(openCall.params.display).toBe("disp-2");
  const openId = openCall.params.operation_id as string;

  const sources = await desktop.sources();
  expect(sources).toEqual({
    switchable: true,
    sources: [
      { id: "disp-1", name: "Built-in Retina", width: 3456, height: 2234, primary: true, active: false },
      { id: "disp-2", name: "Studio Display", width: 5120, height: 2880, primary: false, active: true },
    ],
  });
  expect(calls.at(-1)).toEqual({ op: "DesktopSources", params: {}, timeout: 5000 });

  const selected = await desktop.selectSource("disp-1");
  expect(selected).toEqual({ source_id: "disp-1", display: "Built-in Retina", width: 3456, height: 2234 });
  expect(calls.at(-1)?.op).toBe("DesktopSelectSource");
  expect(calls.at(-1)?.timeout).toBe(7000);
  expect(calls.at(-1)?.params.desktop_id).toBe(openId);
  expect(calls.at(-1)?.params.source_id).toBe("disp-1");
  expect(calls.at(-1)?.params.operation_id).toMatch(/^op_[A-Za-z0-9_-]{16,128}$/);

  const q1 = await desktop.setQuality({ quality: "motion" });
  expect(q1).toEqual({ quality: "motion", audio: true });
  expect(calls.at(-1)?.op).toBe("DesktopSetQuality");
  expect(calls.at(-1)?.timeout).toBe(7000);
  expect(calls.at(-1)?.params.desktop_id).toBe(openId);
  expect(calls.at(-1)?.params.quality).toBe("motion");
  expect("audio" in (calls.at(-1)?.params ?? {})).toBe(false);

  const q2 = await desktop.setQuality({ audio: false });
  expect(q2).toEqual({ quality: "detail", audio: false });
  expect(calls.at(-1)?.params.audio).toBe(false);
  expect("quality" in (calls.at(-1)?.params ?? {})).toBe(false);

  // Bad response shapes fail closed with bad_response.
  nextReply = { switchable: "yes", sources: [] };
  await expect(desktop.sources()).rejects.toMatchObject({ code: "bad_response" });
  nextReply = { source_id: "", display: "x", width: 100, height: 100 };
  await expect(desktop.selectSource("disp-1")).rejects.toMatchObject({ code: "bad_response" });
  nextReply = { quality: "ultra", audio: true };
  await expect(desktop.setQuality({ quality: "balanced" })).rejects.toMatchObject({ code: "bad_response" });

  await desktop.close();
  await expect(desktop.sources()).rejects.toThrow("disconnected");
  await expect(desktop.selectSource("disp-1")).rejects.toThrow("disconnected");
  await expect(desktop.setQuality({ quality: "balanced" })).rejects.toThrow("disconnected");
});
